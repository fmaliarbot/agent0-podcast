import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { SlackChannel, SlackMessage } from '../../memory/types';
import { MemoryIngester, type SlackClient } from '../../memory/ingester';

/**
 * Mock Slack client for testing (typed as SlackClient at use site)
 */
function createMockSlackClient(): {
  conversations: {
    list: ReturnType<typeof vi.fn>;
    history: ReturnType<typeof vi.fn>;
    replies: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
  };
} {
  return {
    conversations: {
      list: vi.fn(),
      history: vi.fn(),
      replies: vi.fn(),
      info: vi.fn(),
    },
  };
}

/**
 * Mock QMD module
 */
vi.mock('../../memory/qmd', () => ({
  qmdUpdate: vi.fn().mockResolvedValue(true),
  qmdEmbed: vi.fn().mockResolvedValue(true),
  isEmbedEnabled: vi.fn().mockReturnValue(false),
}));

/**
 * Mock the Summarizer to avoid calling Claude API
 */
vi.mock('../../memory/summarizer', () => {
  return {
    Summarizer: class MockSummarizer {
      summarizeIncident = vi.fn().mockResolvedValue({
        title: 'Test Incident',
        summary: 'Test incident summary',
        errorPatterns: ['Test error'],
        resolution: 'Test resolution',
        keyMessages: ['Test message'],
      });
      summarizeInvestigation = vi.fn().mockResolvedValue({
        title: 'Test Investigation',
        question: 'Test question?',
        findings: ['Test finding'],
        filesExamined: ['test.ts'],
      });
      resolveUsersInMessages = vi.fn().mockImplementation((msgs) => msgs);
      getUserCache = vi.fn().mockReturnValue(new Map());
      setSlackUsersClient = vi.fn();
    },
    createSummarizer: vi.fn(),
  };
});

describe('MemoryIngester', () => {
  let testMemoryDir: string;
  let mockSlackClient: ReturnType<typeof createMockSlackClient>;
  let ingester: MemoryIngester;

  beforeEach(() => {
    testMemoryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-ingester-test-'));

    mockSlackClient = createMockSlackClient();

    ingester = new MemoryIngester({
      config: {
        memoryPath: testMemoryDir,
        qmdCollectionName: 'test-memory',
        pollIntervalMinutes: 30,
        confidenceThreshold: 0.5,
        maxResults: 5,
        storeRaw: true,
        incidentChannelPatterns: ['inc-*', 'incident-*', 'outage-*'],
        includeChannelPatterns: ['inc-*', 'incident-*', 'outage-*'],
        includeChannelIds: {},
      },
      slackClient: mockSlackClient as unknown as SlackClient,
      debounceMs: 100, // Short debounce for testing
    });
  });

  afterEach(() => {
    ingester.cancelAllPending();
    fs.rmSync(testMemoryDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('incident ingestion', () => {
    const mockChannel: SlackChannel = { id: 'C123', name: 'inc-redis-down', is_member: true };

    const mockMessages: SlackMessage[] = [
      { ts: '1700000000.000000', user: 'U123', text: 'Redis is down!' },
      { ts: '1700000001.000000', user: 'U456', text: 'Error: ECONNREFUSED' },
      { ts: '1700000002.000000', user: 'U123', text: 'Restarted, back up now' },
    ];

    it('identifies incident channels by name pattern', () => {
      expect(ingester.isIncidentChannel('inc-redis-down')).toBe(true);
      expect(ingester.isIncidentChannel('incident-api-500')).toBe(true);
      expect(ingester.isIncidentChannel('outage-db')).toBe(true);
      expect(ingester.isIncidentChannel('general')).toBe(false);
      expect(ingester.isIncidentChannel('engineering')).toBe(false);
    });

    it('debounces incident messages', async () => {
      vi.useFakeTimers();

      // First message - starts debounce
      ingester.onIncidentMessage('C123', 'inc-redis-down');
      expect(ingester.getPendingIncidentCount()).toBe(1);

      // Second message before debounce - resets timer
      vi.advanceTimersByTime(50);
      ingester.onIncidentMessage('C123', 'inc-redis-down');
      expect(ingester.getPendingIncidentCount()).toBe(1);

      // Verify timer was reset (still pending after original would have fired)
      vi.advanceTimersByTime(60);
      expect(ingester.getPendingIncidentCount()).toBe(1);

      vi.useRealTimers();
    });

    it('ingests after debounce period', async () => {
      vi.useFakeTimers();

      mockSlackClient.conversations.info.mockResolvedValue({
        ok: true,
        channel: mockChannel,
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [...mockMessages].reverse(),
      });

      ingester.onIncidentMessage('C123', 'inc-redis-down');

      // Before debounce completes - no files
      vi.advanceTimersByTime(50);
      let files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'incidents'));
      expect(files).toHaveLength(0);

      // After debounce completes
      await vi.advanceTimersByTimeAsync(100);
      files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'incidents'));
      expect(files).toHaveLength(1);

      vi.useRealTimers();
    });

    it('ingests immediately on resolve', async () => {
      mockSlackClient.conversations.info.mockResolvedValue({
        ok: true,
        channel: mockChannel,
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [...mockMessages].reverse(),
      });

      await ingester.onIncidentResolved('C123');

      const files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'incidents'));
      expect(files).toHaveLength(1);
    });

    it('writes markdown with correct frontmatter', async () => {
      mockSlackClient.conversations.info.mockResolvedValue({
        ok: true,
        channel: mockChannel,
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [...mockMessages].reverse(),
      });

      await ingester.onIncidentResolved('C123');

      const files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'incidents'));
      const content = fs.readFileSync(
        path.join(testMemoryDir, 'slack', 'incidents', files[0]),
        'utf-8'
      );
      expect(content).toContain('type: incident');
      expect(content).toContain('channel: inc-redis-down');
      expect(content).toContain('# Test Incident');
    });

    it('stores raw JSON when configured', async () => {
      mockSlackClient.conversations.info.mockResolvedValue({
        ok: true,
        channel: mockChannel,
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [...mockMessages].reverse(),
      });

      await ingester.onIncidentResolved('C123');

      const rawFiles = fs.readdirSync(path.join(testMemoryDir, 'slack', 'raw', 'incidents'));
      expect(rawFiles).toHaveLength(1);

      const rawContent = JSON.parse(
        fs.readFileSync(
          path.join(testMemoryDir, 'slack', 'raw', 'incidents', rawFiles[0]),
          'utf-8'
        )
      );
      expect(rawContent.messages).toHaveLength(3);
    });

    it('ignores non-incident channels', () => {
      ingester.onIncidentMessage('C456', 'general');
      expect(ingester.getPendingIncidentCount()).toBe(0);
    });
  });

  describe('investigation ingestion', () => {
    const mockThreadMessages: SlackMessage[] = [
      { ts: '1700000000.000000', user: 'U123', text: '@agent0 why is checkout slow?' },
      { ts: '1700000001.000000', user: 'UBOT', text: 'Looking into it...' },
      { ts: '1700000002.000000', user: 'UBOT', text: 'Found N+1 query in checkout.ts' },
    ];

    it('ingests investigation on complete', async () => {
      mockSlackClient.conversations.replies.mockResolvedValue({
        ok: true,
        messages: mockThreadMessages,
      });

      await ingester.onInvestigationComplete('C123', '1700000000.000000');

      const files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'investigations'));
      expect(files).toHaveLength(1);
    });

    it('skips already ingested investigations', async () => {
      mockSlackClient.conversations.replies.mockResolvedValue({
        ok: true,
        messages: mockThreadMessages,
      });

      // First call - ingests
      await ingester.onInvestigationComplete('C123', '1700000000.000000');
      expect(mockSlackClient.conversations.replies).toHaveBeenCalledTimes(1);

      // Second call - skips
      await ingester.onInvestigationComplete('C123', '1700000000.000000');
      expect(mockSlackClient.conversations.replies).toHaveBeenCalledTimes(1);
    });

    it('writes markdown with correct frontmatter', async () => {
      mockSlackClient.conversations.replies.mockResolvedValue({
        ok: true,
        messages: mockThreadMessages,
      });

      await ingester.onInvestigationComplete('C123', '1700000000.000000');

      const files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'investigations'));
      const content = fs.readFileSync(
        path.join(testMemoryDir, 'slack', 'investigations', files[0]),
        'utf-8'
      );
      expect(content).toContain('type: investigation');
      expect(content).toContain('thread_ts:');
      expect(content).toContain('# Test Investigation');
    });
  });

  describe('QMD integration', () => {
    it('triggers QMD update after investigation ingestion', async () => {
      const { qmdUpdate, qmdEmbed } = await import('../../memory/qmd');

      mockSlackClient.conversations.replies.mockResolvedValue({
        ok: true,
        messages: [{ ts: '1700000000.000000', user: 'U123', text: 'Test' }],
      });

      await ingester.onInvestigationComplete('C123', '1700000000.000000');

      expect(qmdUpdate).toHaveBeenCalledWith('test-memory');
      expect(qmdEmbed).not.toHaveBeenCalled();
    });

    it('triggers QMD update and embed when QMD_EMBED_ENABLED=true', async () => {
      const { qmdUpdate, qmdEmbed, isEmbedEnabled } = await import('../../memory/qmd');
      vi.mocked(isEmbedEnabled).mockReturnValue(true);

      mockSlackClient.conversations.replies.mockResolvedValue({
        ok: true,
        messages: [{ ts: '1700000000.000000', user: 'U123', text: 'Test' }],
      });

      await ingester.onInvestigationComplete('C123', '1700000000.000000');

      expect(qmdUpdate).toHaveBeenCalledWith('test-memory');
      expect(qmdEmbed).toHaveBeenCalledWith('test-memory');

      vi.mocked(isEmbedEnabled).mockReturnValue(false);
    });

    it('triggers QMD update after incident ingestion', async () => {
      const { qmdUpdate, qmdEmbed } = await import('../../memory/qmd');
      vi.mocked(qmdEmbed).mockClear();

      mockSlackClient.conversations.info.mockResolvedValue({
        ok: true,
        channel: { id: 'C123', name: 'inc-test', is_member: true },
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [{ ts: '1700000000.000000', user: 'U123', text: 'Test' }],
      });

      await ingester.onIncidentResolved('C123');

      expect(qmdUpdate).toHaveBeenCalledWith('test-memory');
      expect(qmdEmbed).not.toHaveBeenCalled();
    });
  });

  describe('config file support', () => {
    it('can reload incident patterns from config file', () => {
      // Initial patterns from constructor
      expect(ingester.getIncidentChannelPatterns()).toEqual(['inc-*', 'incident-*', 'outage-*']);

      // Write a config file with new patterns
      const configPath = path.join(testMemoryDir, 'memory-config.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({ incidentChannelPatterns: ['sev1-*', 'sev2-*', 'outage-*'] })
      );

      // Reload config
      ingester.reloadConfig();

      // Check new patterns are active
      expect(ingester.getIncidentChannelPatterns()).toEqual(['sev1-*', 'sev2-*', 'outage-*']);
      expect(ingester.isIncidentChannel('sev1-db-down')).toBe(true);
      expect(ingester.isIncidentChannel('inc-redis-down')).toBe(false);
    });

    it('keeps existing patterns if config file is missing or invalid', () => {
      const originalPatterns = ingester.getIncidentChannelPatterns();

      // Write invalid JSON
      const configPath = path.join(testMemoryDir, 'memory-config.json');
      fs.writeFileSync(configPath, 'not valid json');

      // Reload config - should not crash, should keep original patterns
      ingester.reloadConfig();
      expect(ingester.getIncidentChannelPatterns()).toEqual(originalPatterns);
    });
  });

  describe('utilities', () => {
    it('flushes all pending incidents', async () => {
      vi.useFakeTimers();

      mockSlackClient.conversations.info.mockResolvedValue({
        ok: true,
        channel: { id: 'C123', name: 'inc-test', is_member: true },
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [{ ts: '1700000000.000000', user: 'U123', text: 'Test' }],
      });

      // Queue up some incidents
      ingester.onIncidentMessage('C123', 'inc-test1');
      ingester.onIncidentMessage('C456', 'inc-test2');
      expect(ingester.getPendingIncidentCount()).toBe(2);

      // Flush immediately
      await ingester.flushPending();
      expect(ingester.getPendingIncidentCount()).toBe(0);

      vi.useRealTimers();
    });

    it('cancels all pending timers on cleanup', () => {
      vi.useFakeTimers();

      ingester.onIncidentMessage('C123', 'inc-test1');
      ingester.onIncidentMessage('C456', 'inc-test2');
      expect(ingester.getPendingIncidentCount()).toBe(2);

      ingester.cancelAllPending();
      expect(ingester.getPendingIncidentCount()).toBe(0);

      vi.useRealTimers();
    });
  });
});

// Export mocks for use in other test files
export { createMockSlackClient, type SlackClient };
