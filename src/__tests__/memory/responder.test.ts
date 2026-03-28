import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MemoryResponder, type SlackPostClient } from '../../memory/responder';

// Mock QMD module (responder uses qmdSearch for fast BM25 search)
vi.mock('../../memory/qmd', () => ({
  qmdSearch: vi.fn(),
  isQmdAvailable: vi.fn(),
}));

/**
 * Mock Slack client for testing
 */
function createMockSlackClient(): SlackPostClient & {
  chat: { postMessage: ReturnType<typeof vi.fn> };
} {
  return {
    chat: {
      postMessage: vi.fn().mockResolvedValue({ ok: true }),
    },
  };
}

describe('MemoryResponder', () => {
  let mockSlackClient: ReturnType<typeof createMockSlackClient>;
  let responder: MemoryResponder;

  beforeEach(async () => {
    mockSlackClient = createMockSlackClient();

    responder = new MemoryResponder({
      config: {
        memoryPath: '/memory',
        qmdCollectionName: 'test-memory',
        pollIntervalMinutes: 30,
        confidenceThreshold: 0.5,
        maxResults: 5,
        storeRaw: false,
        incidentChannelPatterns: ['inc-*', 'incident-*', 'outage-*'],
        includeChannelPatterns: ['inc-*', 'incident-*', 'outage-*'],
        includeChannelIds: {},
      },
      slackClient: mockSlackClient,
    });

    // Setup QMD mock
    const { isQmdAvailable } = await import('../../memory/qmd');
    vi.mocked(isQmdAvailable).mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('search', () => {
    it('queries QMD with user question', async () => {
      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockResolvedValue([]);

      await responder.search('redis timeout');

      expect(qmdSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          query: 'redis timeout',
          collection: 'test-memory',
        })
      );
    });

    it('returns QMD results directly', async () => {
      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockResolvedValue([
        { path: '/memory/slack/incidents/redis.md', score: 0.9, title: 'Redis Down', snippet: 'Redis crashed' },
      ]);

      const results = await responder.search('redis');

      expect(results).toHaveLength(1);
      expect(results[0].score).toBe(0.9);
      expect(results[0].title).toBe('Redis Down');
      expect(results[0].snippet).toBe('Redis crashed');
    });

    it('filters results below confidence threshold', async () => {
      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockResolvedValue([
        { path: '/memory/slack/incidents/redis.md', score: 0.8, title: 'Redis Down' },
        { path: '/memory/slack/channels/checkout.md', score: 0.3, title: 'Checkout' }, // Below 0.5 threshold
      ]);

      const results = await responder.search('test query');

      expect(results).toHaveLength(1);
      expect(results[0].score).toBe(0.8);
    });

    it('limits to maxResults', async () => {
      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockResolvedValue(
        Array.from({ length: 8 }, (_, i) => ({
          path: `/memory/slack/incidents/inc-${i}.md`,
          score: 0.9 - i * 0.02,
          title: `Incident ${i}`,
        }))
      );

      const results = await responder.search('test query');

      expect(results.length).toBeLessThanOrEqual(5);
    });

    it('handles QMD query failure gracefully', async () => {
      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockRejectedValue(new Error('QMD error'));

      const results = await responder.search('test query');

      expect(results).toEqual([]);
    });
  });

  describe('formatResponse', () => {
    it('formats results with title and confidence', () => {
      const response = responder.formatResponse([
        { path: '/memory/slack/incidents/redis.md', score: 0.9, title: 'Redis Down', snippet: 'Redis crashed hard' },
      ]);

      expect(response.hasRelevantMemories).toBe(true);
      expect(response.formattedText).toContain('Redis Down');
      expect(response.formattedText).toContain('Confidence: high');
      expect(response.formattedText).toContain('90%');
    });

    it('handles multiple results', () => {
      const response = responder.formatResponse([
        { path: '/memory/a.md', score: 0.9, title: 'First' },
        { path: '/memory/b.md', score: 0.85, title: 'Second' },
      ]);

      expect(response.formattedText).toContain('1.');
      expect(response.formattedText).toContain('2.');
      expect(response.memories).toHaveLength(2);
    });

    it('returns empty for no results', () => {
      const response = responder.formatResponse([]);

      expect(response.hasRelevantMemories).toBe(false);
      expect(response.formattedText).toBe('');
    });

    it('formats as Slack blocks', () => {
      const blocks = (responder as any).formatAsBlocks([
        { path: '/memory/a.md', score: 0.9, title: 'Test' },
      ]);

      expect(blocks).toBeInstanceOf(Array);
      expect(blocks.length).toBeGreaterThan(0);
      expect(blocks[0]).toHaveProperty('type', 'section');
    });
  });

  describe('formatContextForInvestigation', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-test-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('returns empty string for empty results', () => {
      expect(responder.formatContextForInvestigation([])).toBe('');
    });

    it('returns full file contents with title and score header', () => {
      const filePath = path.join(tmpDir, 'redis.md');
      fs.writeFileSync(filePath, [
        '---',
        'type: incident',
        'channel_id: C123',
        'slack_link: https://slack.com/archives/C123',
        '---',
        '# Redis Connection Timeout',
        '',
        '## Summary',
        'Redis experienced connection timeouts due to memory pressure.',
      ].join('\n'));

      const formatted = responder.formatContextForInvestigation([
        { path: filePath, score: 0.9, title: 'Redis Connection Timeout', snippet: 'Redis experienced...' },
      ]);

      expect(formatted).toContain('Memory Result 1: **Redis Connection Timeout**');
      expect(formatted).toContain('90% relevant');
      expect(formatted).toContain('slack_link: https://slack.com/archives/C123');
      expect(formatted).toContain('Redis experienced connection timeouts due to memory pressure.');
    });

    it('includes full frontmatter with people_involved and slack_link', () => {
      const filePath = path.join(tmpDir, 'incident.md');
      fs.writeFileSync(filePath, [
        '---',
        'type: incident',
        'channel: incident-2025-12-09-wethehobby',
        'channel_id: C0A2K197Q82',
        'slack_link: https://slack.com/archives/C0A2K197Q82',
        'people_involved:',
        '  - name: "U05RWF9T7C5"',
        '    role: investigator',
        '    contribution: "Fixed websocket stale state"',
        '---',
        '# $1 Auction Display Issues',
        '',
        '## Summary',
        'Websocket connection stale state caused bidding failures.',
      ].join('\n'));

      const formatted = responder.formatContextForInvestigation([
        { path: filePath, score: 0.89, title: '$1 Auction Display Issues', snippet: 'websocket stale' },
      ]);

      expect(formatted).toContain('slack_link: https://slack.com/archives/C0A2K197Q82');
      expect(formatted).toContain('U05RWF9T7C5');
      expect(formatted).toContain('Fixed websocket stale state');
      expect(formatted).toContain('Websocket connection stale state caused bidding failures.');
    });

    it('falls back to snippet when file cannot be read', () => {
      const formatted = responder.formatContextForInvestigation([
        {
          path: '/nonexistent/path.md',
          score: 0.85,
          title: 'Test Incident',
          snippet: '@@ -10,4 @@ (9 before, 20 after)\n\nActual content here.',
        },
      ]);

      expect(formatted).toContain('**Test Incident**');
      expect(formatted).toContain('85% relevant');
      expect(formatted).toContain('Actual content here.');
      expect(formatted).not.toContain('@@');
    });

    it('formats multiple results with numbered delimiters', () => {
      const file1 = path.join(tmpDir, 'a.md');
      const file2 = path.join(tmpDir, 'b.md');
      fs.writeFileSync(file1, '---\ntype: incident\n---\n# Redis Down');
      fs.writeFileSync(file2, '---\ntype: incident\n---\n# Checkout Slow');

      const formatted = responder.formatContextForInvestigation([
        { path: file1, score: 0.9, title: 'Redis Down' },
        { path: file2, score: 0.85, title: 'Checkout Slow' },
      ]);

      expect(formatted).toContain('Memory Result 1: **Redis Down**');
      expect(formatted).toContain('Memory Result 2: **Checkout Slow**');
      expect(formatted).toContain('End Memory Result 1');
      expect(formatted).toContain('End Memory Result 2');
    });

    it('handles missing title gracefully', () => {
      const formatted = responder.formatContextForInvestigation([
        { path: '/nonexistent/path.md', score: 0.9 },
      ]);

      expect(formatted).toContain('**Untitled**');
    });
  });

  describe('respond', () => {
    it('posts memory context in thread', async () => {
      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockResolvedValue([
        { path: '/memory/a.md', score: 0.9, title: 'Redis Down', snippet: 'Redis crashed' },
      ]);

      await responder.respond({
        query: 'redis timeout',
        channel: 'C123',
        threadTs: '1234567890.000000',
      });

      expect(mockSlackClient.chat.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'C123',
          thread_ts: '1234567890.000000',
        })
      );
    });

    it('skips posting when no relevant memories', async () => {
      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockResolvedValue([]);

      const response = await responder.respond({
        query: 'something random',
        channel: 'C123',
      });

      expect(response.hasRelevantMemories).toBe(false);
      expect(mockSlackClient.chat.postMessage).not.toHaveBeenCalled();
    });

    it('handles QMD unavailable gracefully', async () => {
      const { isQmdAvailable } = await import('../../memory/qmd');
      vi.mocked(isQmdAvailable).mockResolvedValue(false);

      const response = await responder.respond({
        query: 'test',
        channel: 'C123',
      });

      expect(response.hasRelevantMemories).toBe(false);
      expect(mockSlackClient.chat.postMessage).not.toHaveBeenCalled();
    });

    it('handles posting failure gracefully', async () => {
      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockResolvedValue([
        { path: '/memory/a.md', score: 0.9, title: 'Test', snippet: 'content' },
      ]);

      mockSlackClient.chat.postMessage.mockRejectedValue(new Error('Slack error'));

      // Should not throw
      const response = await responder.respond({
        query: 'redis',
        channel: 'C123',
      });

      expect(response.hasRelevantMemories).toBe(true);
    });
  });
});

export { createMockSlackClient, type SlackPostClient };
