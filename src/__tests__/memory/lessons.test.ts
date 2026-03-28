import { describe, it, expect, beforeEach, vi } from 'vitest';
import { LessonsGenerator } from '../../memory-service/lessons';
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

function mockLlmResponse(text: string) {
  mockCreate.mockResolvedValueOnce({
    content: [{ type: 'text', text }],
  });
}

describe('LessonsGenerator', () => {
  let mockNats: ReturnType<typeof createMockNats>;
  let generator: LessonsGenerator;

  beforeEach(() => {
    mockNats = createMockNats();
    generator = new LessonsGenerator(mockNats as any, {
      memoryRepoPath: '/tmp/test-memory',
      model: 'claude-sonnet-4-20250514',
      apiKey: 'test-key',
      maxOutputTokens: 500,
      timeoutMs: 10_000,
      natsTimeoutMs: 5_000,
    });
    mockCreate.mockReset();
  });

  it('skips when summary is too short', async () => {
    const result = await generator.processSession('short', 'session-123');
    expect(result.success).toBe(true);
    expect(result.updated).toBe(false);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('extracts lessons from session with corrections', async () => {
    const summary = `The user asked about Redis connection pooling. I initially suggested checking 
    the config file but the user corrected me — the actual setting is in the environment variables 
    for the ECS task definition. After checking, found the pool size was set to 5 instead of 50.`;

    mockLlmResponse(`# Lessons Learned

## Infrastructure
- When investigating Redis connection pooling, check ECS task definition env vars first, not config files
- Default pool size in production should be 50, not 5`);

    const result = await generator.processSession(summary, 'session-abc');
    expect(result.success).toBe(true);
    expect(result.updated).toBe(true);
    expect(result.lessonsAdded).toBe(2);

    const written = mockNats.getFile('lessons.md');
    expect(written).toContain('Redis connection pooling');
    expect(written).toContain('ECS task definition');
  });

  it('preserves existing lessons when adding new ones', async () => {
    mockNats = createMockNats({
      'lessons.md': '# Lessons Learned\n\n## Infrastructure\n- Always check Datadog APM first\n',
    });
    generator = new LessonsGenerator(mockNats as any, {
      memoryRepoPath: '/tmp/test-memory',
      model: 'claude-sonnet-4-20250514',
      apiKey: 'test-key',
      maxOutputTokens: 500,
      timeoutMs: 10_000,
      natsTimeoutMs: 5_000,
    });

    const summary = `User corrected me on Elixir pattern matching. I used case when with 
    should have used a multi-clause function head for cleaner code.`.padEnd(60, '.');

    mockLlmResponse(`# Lessons Learned

## Infrastructure
- Always check Datadog APM first

## Code Patterns
- In Elixir, prefer multi-clause function heads over case statements for pattern matching`);

    const result = await generator.processSession(summary, 'session-xyz');
    expect(result.success).toBe(true);
    expect(result.updated).toBe(true);
    expect(result.lessonsAdded).toBe(1);
  });

  it('returns NO_CHANGE when no corrections found', async () => {
    const summary = `Investigated a checkout timeout. Found it was caused by a slow database query 
    on the orders table. Recommended adding an index. User confirmed the fix worked.`.padEnd(60, '.');

    mockLlmResponse('NO_CHANGE');

    const result = await generator.processSession(summary, 'session-ok');
    expect(result.success).toBe(true);
    expect(result.updated).toBe(false);
    expect(result.lessonsAdded).toBe(0);
  });

  it('handles LLM failure gracefully', async () => {
    const summary = 'A meaningful investigation summary with enough detail to process.'.padEnd(60, '.');
    mockCreate.mockRejectedValueOnce(new Error('API rate limit'));

    const result = await generator.processSession(summary, 'session-fail');
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('writes to daemon via NATS', async () => {
    const summary = 'User corrected me about the deployment process — should use Helm, not kubectl apply.'.padEnd(60, '.');

    mockLlmResponse('# Lessons\n\n## Deployment\n- Use Helm charts for all deployments, not raw kubectl apply');

    await generator.processSession(summary, 'session-write');

    expect(mockNats.request).toHaveBeenCalledWith(
      Topics.contextFileWrite(),
      expect.objectContaining({ file: 'lessons.md' }),
      expect.any(Object)
    );
  });
});
