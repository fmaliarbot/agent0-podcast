import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SynthesisJob } from '../../memory-service/synthesis';
import { Topics } from '../../nats';

const mockCreate = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { create: mockCreate };
  },
}));

function createMockNats(files: Record<string, string> = {}) {
  const store: Record<string, string> = { ...files };
  return {
    request: vi.fn(async (topic: string, data: any) => {
      if (topic === Topics.contextFileRead()) {
        return { success: true, content: store[data.file] || '' };
      }
      if (topic === Topics.contextFileWrite()) {
        store[data.file] = data.content;
        return { success: true, bytesWritten: data.content.length };
      }
      return { success: false, error: 'unknown topic' };
    }),
    getFile: (name: string) => store[name] || '',
  };
}

function mockAnthropicResponse(text: string) {
  mockCreate.mockResolvedValueOnce({
    content: [{ type: 'text', text }],
  });
}

describe('SynthesisJob', () => {
  let tmpDir: string;
  let memoryDir: string;
  let lastRunFile: string;
  let mockNats: ReturnType<typeof createMockNats>;
  let job: SynthesisJob;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthesis-test-'));
    memoryDir = path.join(tmpDir, 'memory');
    lastRunFile = path.join(memoryDir, '.synthesis-last-run');

    fs.mkdirSync(path.join(memoryDir, 'slack', 'incidents'), { recursive: true });

    mockNats = createMockNats();
    job = new SynthesisJob(mockNats as any, {
      memoryRepoPath: memoryDir,
      slackLookbackDays: 7,
      model: 'claude-opus-4-20250514',
      apiKey: 'test-key',
      maxOutputTokens: 500,
      timeoutMs: 10_000,
      natsTimeoutMs: 5_000,
      lastRunFile,
    });

    mockCreate.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('skips when no data and not forced', async () => {
    const result = await job.run(false);
    expect(result.success).toBe(true);
    expect(result.tokensGenerated).toBeUndefined();
    expect(mockNats.getFile('operational-context.md')).toBe('');
  });

  it('skips when no new summaries since last run', async () => {
    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'old-incident.md'),
      '# Old Incident\nAlready processed.'
    );

    // Mark last run as after the file was written
    fs.writeFileSync(lastRunFile, String(Date.now() + 1000), 'utf-8');

    const result = await job.run(false);
    expect(result.success).toBe(true);
    expect(result.tokensGenerated).toBeUndefined();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('runs when forced even with no new data', async () => {
    mockAnthropicResponse('## Recent Patterns\n\nNo recent activity detected.');

    const result = await job.run(true);
    expect(result.success).toBe(true);
    expect(mockCreate).toHaveBeenCalledOnce();
  });

  it('runs when there are summaries newer than last run', async () => {
    // Set last run to the past
    fs.writeFileSync(lastRunFile, String(Date.now() - 60_000), 'utf-8');

    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'new-incident.md'),
      '# New Incident\nJust happened.'
    );

    mockAnthropicResponse('## Recent Patterns\n\n- New incident observed');

    const result = await job.run();
    expect(result.success).toBe(true);
    expect(mockCreate).toHaveBeenCalledOnce();
  });

  it('handles NO_CHANGE response without writing', async () => {
    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'x.md'),
      '# Incident\nAlready covered.'
    );

    mockAnthropicResponse('NO_CHANGE');

    const result = await job.run();
    expect(result.success).toBe(true);
    expect(result.tokensGenerated).toBeUndefined();
    expect(mockNats.getFile('operational-context.md')).toBe('');
  });

  it('saves last run timestamp after successful synthesis', async () => {
    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'x.md'),
      '# Incident\nDetails.'
    );

    mockAnthropicResponse('## Patterns\n- New pattern');

    await job.run();

    expect(fs.existsSync(lastRunFile)).toBe(true);
    const ts = parseInt(fs.readFileSync(lastRunFile, 'utf-8').trim(), 10);
    expect(ts).toBeGreaterThan(Date.now() - 5000);
  });

  it('gathers Slack summaries and calls LLM', async () => {
    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'test-incident.md'),
      '---\ntype: incident\n---\n# Test Incident\nSomething happened.'
    );

    mockAnthropicResponse('## Recent Patterns\n\n- Test incident observed');

    const result = await job.run();
    expect(result.success).toBe(true);
    expect(result.tokensGenerated).toBeGreaterThan(0);
    expect(result.slackSummaryCount).toBe(1);

    const written = mockNats.getFile('operational-context.md');
    expect(written).toContain('auto-generated');
    expect(written).toContain('Test incident observed');
  });

  it('includes Slack content in LLM prompt', async () => {
    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'test-incident.md'),
      '---\ntype: incident\n---\n# Redis Outage\nPool exhaustion.'
    );

    mockAnthropicResponse('## Recent Patterns\n\n- Redis pool issues');

    await job.run();

    const createCall = mockCreate.mock.calls[0][0];
    const userMessage = createCall.messages[0].content;
    expect(userMessage).toContain('Redis Outage');
  });

  it('does not duplicate directives.md content in prompt', async () => {
    mockNats = createMockNats({ 'directives.md': '# Directives\n- always check Datadog first' });
    job = new SynthesisJob(mockNats as any, {
      memoryRepoPath: memoryDir,
      slackLookbackDays: 7,
      model: 'claude-opus-4-20250514',
      apiKey: 'test-key',
      maxOutputTokens: 500,
      timeoutMs: 10_000,
      lastRunFile,
    });

    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'x.md'),
      '# Some incident\nDetails here.'
    );

    mockAnthropicResponse('## Recent Patterns\n\nMinimal.');

    await job.run();

    const createCall = mockCreate.mock.calls[0][0];
    const userMessage = createCall.messages[0].content;
    expect(userMessage).toContain('DO NOT duplicate');
    expect(userMessage).toContain('always check Datadog first');
  });

  it('passes system prompt with synthesis rules including NO_CHANGE', async () => {
    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'x.md'),
      '# Incident\nTest.'
    );

    mockAnthropicResponse('## Patterns\n- New pattern');

    await job.run();

    const createCall = mockCreate.mock.calls[0][0];
    expect(createCall.system).toContain('INCREMENTALLY UPDATE');
    expect(createCall.system).toContain('NO_CHANGE');
    expect(createCall.model).toBe('claude-opus-4-20250514');
    expect(createCall.temperature).toBe(0.3);
    expect(createCall.max_tokens).toBe(500);
  });

  it('handles LLM failure gracefully', async () => {
    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'x.md'),
      '# Incident\nTest.'
    );

    mockCreate.mockRejectedValueOnce(new Error('Connection refused'));

    const result = await job.run();
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('handles empty LLM response', async () => {
    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'x.md'),
      '# Incident\nTest.'
    );

    mockCreate.mockResolvedValueOnce({ content: [] });

    const result = await job.run();
    expect(result.success).toBe(false);
    expect(result.error).toContain('empty');
  });

  it('writes operational-context.md to daemon via NATS', async () => {
    fs.writeFileSync(
      path.join(memoryDir, 'slack', 'incidents', 'x.md'),
      '# Incident\nData.'
    );

    mockAnthropicResponse('## Patterns\n- New pattern');

    await job.run();

    expect(mockNats.request).toHaveBeenCalledWith(
      Topics.contextFileWrite(),
      expect.objectContaining({ file: 'operational-context.md' }),
      expect.any(Object)
    );
  });

  describe('computeDiff', () => {
    it('detects added and removed items', () => {
      const oldContent = `# Context\n\n## Patterns\n- Redis pool issues\n- Checkout timeouts\n`;
      const newContent = `# Context\n\n## Patterns\n- Redis pool issues\n- New bidding latency\n`;
      const diff = job.computeDiff(oldContent, newContent);
      expect(diff.added).toEqual(['New bidding latency']);
      expect(diff.removed).toEqual(['Checkout timeouts']);
      expect(diff.unchanged).toBe(1);
    });

    it('handles empty old content', () => {
      const diff = job.computeDiff('', '## Patterns\n- Item one\n- Item two\n');
      expect(diff.added).toHaveLength(2);
      expect(diff.removed).toHaveLength(0);
      expect(diff.unchanged).toBe(0);
    });

    it('handles identical content', () => {
      const content = '## Patterns\n- Same item\n';
      const diff = job.computeDiff(content, content);
      expect(diff.added).toHaveLength(0);
      expect(diff.removed).toHaveLength(0);
      expect(diff.unchanged).toBe(1);
    });
  });
});
