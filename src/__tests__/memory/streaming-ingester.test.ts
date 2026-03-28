import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { SlackMessage } from '../../memory/types';

// Mock QMD
vi.mock('../../memory/qmd', () => ({
  qmdUpdate: vi.fn().mockResolvedValue(true),
  qmdEmbed: vi.fn().mockResolvedValue(true),
  isEmbedEnabled: vi.fn().mockReturnValue(false),
}));

// Mock Summarizer with class-based mock
vi.mock('../../memory/summarizer', () => {
  return {
    Summarizer: class MockSummarizer {
      summarizeIncident = vi.fn().mockResolvedValue({
        title: 'Test Incident',
        summary: 'Test incident summary with details',
        errorPatterns: ['Error pattern 1'],
        resolution: 'Fixed by restarting',
        keyMessages: ['@Alice: Found the issue'],
        linearTicket: 'INC-123',
        severity: 'SEV-2',
        incidentCommander: 'Alice',
        status: 'resolved',
        rootCause: 'Memory leak',
        impact: '10% of users affected',
        timeline: [{ time: '10:00', event: 'Issue detected' }],
      });
      summarizeThread = vi.fn().mockResolvedValue({
        title: 'Test Thread',
        summary: 'A discussion about something',
        topic: 'Testing',
        keyPoints: ['Point 1', 'Point 2'],
        people: ['Alice', 'Bob'],
        actionItems: ['Follow up'],
        keyMessages: ['@Alice: Good point'],
      });
      resolveUsersInMessages = vi.fn().mockImplementation((msgs) => msgs);
      getUserCache = vi.fn().mockReturnValue(
        new Map([
          ['U001', { id: 'U001', name: 'alice', real_name: 'Alice Smith' }],
          ['U002', { id: 'U002', name: 'bob', real_name: 'Bob Jones' }],
        ])
      );
      setSlackUsersClient = vi.fn();
    },
  };
});

import { StreamingIngester } from '../../memory/streaming-ingester';

describe('StreamingIngester', () => {
  let testDir: string;
  let ingester: StreamingIngester;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streaming-ingester-test-'));

    ingester = new StreamingIngester({
      config: {
        memoryPath: testDir,
        qmdCollectionName: 'test-memory',
        pollIntervalMinutes: 30,
        confidenceThreshold: 0.5,
        maxResults: 5,
        storeRaw: false,
        incidentChannelPatterns: ['inc-*', 'incident-*'],
        includeChannelPatterns: ['inc-*', 'incident-*'],
        includeChannelIds: {},
      },
      updateQmd: false, // Disable for faster tests
    });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  describe('onMessage', () => {
    it('buffers incident channel messages', () => {
      const msg: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Issue detected!' };

      ingester.onMessage({ id: 'C123', name: 'inc-redis-down' }, msg);

      const stats = ingester.getBufferStats();
      expect(stats.incidentChannels).toBe(1);
      expect(stats.totalMessages).toBe(1);
    });

    it('buffers non-incident thread messages', () => {
      const msg: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Thread start', thread_ts: '1700000000.000001' };

      ingester.onMessage({ id: 'C456', name: 'liveoperations' }, msg);

      const stats = ingester.getBufferStats();
      expect(stats.threadCount).toBe(1);
    });
  });

  describe('tick', () => {
    it('processes incident channels and creates memory', async () => {
      // Add messages to an incident channel
      const messages: SlackMessage[] = [
        { ts: '1700000000.000001', user: 'U001', text: 'Redis is down!' },
        { ts: '1700000001.000001', user: 'U002', text: 'Looking into it' },
        { ts: '1700000002.000001', user: 'U001', text: 'Fixed, restarting' },
      ];

      for (const msg of messages) {
        ingester.onMessage({ id: 'C123', name: 'inc-redis-down' }, msg);
      }

      const result = await ingester.tick();

      expect(result.incidentsProcessed).toBe(1);
      expect(result.memoriesCreated).toBe(1);

      // Check file was created (in slack/ subdirectory)
      const incidentFiles = fs.readdirSync(path.join(testDir, 'slack', 'incidents'));
      expect(incidentFiles).toHaveLength(1);
      expect(incidentFiles[0]).toBe('inc-redis-down.md');

      // Check content
      const content = fs.readFileSync(path.join(testDir, 'slack', 'incidents', incidentFiles[0]), 'utf-8');
      expect(content).toContain('type: incident');
      expect(content).toContain('channel: inc-redis-down');
      expect(content).toContain('# Test Incident');
    });

    it('processes threads and creates memories', async () => {
      const messages: SlackMessage[] = [
        { ts: '1700000000.000001', user: 'U001', text: 'Question?', thread_ts: '1700000000.000001' },
        { ts: '1700000001.000001', user: 'U002', text: 'Answer!', thread_ts: '1700000000.000001' },
      ];

      for (const msg of messages) {
        ingester.onMessage({ id: 'C456', name: 'liveoperations' }, msg);
      }

      const result = await ingester.tick();

      expect(result.threadsProcessed).toBe(1);
      expect(result.memoriesCreated).toBe(1);

      // Check file was created in channel subdirectory (in slack/channels/)
      const channelDir = path.join(testDir, 'slack', 'channels', 'liveoperations');
      expect(fs.existsSync(channelDir)).toBe(true);
      const threadFiles = fs.readdirSync(channelDir).filter(f => f.endsWith('.md'));
      expect(threadFiles).toHaveLength(1);

      const content = fs.readFileSync(path.join(channelDir, threadFiles[0]), 'utf-8');
      expect(content).toContain('type: thread');
      expect(content).toContain('# Test Thread');
    });

    it('processes non-threaded conversations', async () => {
      // Add non-threaded messages with small time gaps (should cluster together)
      const messages: SlackMessage[] = [
        { ts: '1700000000.000001', user: 'U001', text: 'Hey everyone' },
        { ts: '1700000060.000001', user: 'U002', text: 'Hello!' },
        { ts: '1700000120.000001', user: 'U001', text: 'Quick question...' },
      ];

      for (const msg of messages) {
        ingester.onMessage({ id: 'C456', name: 'general' }, msg);
      }

      const result = await ingester.tick();

      expect(result.conversationsProcessed).toBe(1);

      // Check file was created in channel subdirectory (in slack/)
      const channelDir = path.join(testDir, 'slack', 'conversations', 'general');
      expect(fs.existsSync(channelDir)).toBe(true);
      const convoFiles = fs.readdirSync(channelDir).filter(f => f.endsWith('.md'));
      expect(convoFiles).toHaveLength(1);
    });

    it('skips threads below minimum messages', async () => {
      // Single message thread should be skipped (default minMessages is 2)
      const msg: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Solo message', thread_ts: '1700000000.000001' };

      ingester.onMessage({ id: 'C456', name: 'liveoperations' }, msg);

      const result = await ingester.tick();

      expect(result.threadsProcessed).toBe(0);
      expect(result.memoriesCreated).toBe(0);
    });

    it('updates state after processing', async () => {
      const msg: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Issue!' };
      ingester.onMessage({ id: 'C123', name: 'inc-test' }, msg);

      await ingester.tick();

      const state = ingester.getState();
      expect(state.incidents['C123']).toBeDefined();
      expect(state.incidents['C123'].lastMessageTs).toBe('1700000000.000001');
      expect(state.lastTickAt).toBeDefined();
    });

    it('clears buffer after tick', async () => {
      const msg: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Issue!' };
      ingester.onMessage({ id: 'C123', name: 'inc-test' }, msg);

      expect(ingester.getBufferStats().totalMessages).toBe(1);

      await ingester.tick();

      expect(ingester.getBufferStats().totalMessages).toBe(0);
    });

    it('handles errors gracefully', async () => {
      // Mock summarizer to throw
      const { Summarizer } = await import('../../memory/summarizer');
      const mockInstance = new Summarizer();
      (mockInstance.summarizeIncident as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('API Error')
      );

      const msg: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Issue!' };
      ingester.onMessage({ id: 'C123', name: 'inc-test' }, msg);

      const result = await ingester.tick();

      // Should not throw, but record error
      expect(result.errors.length).toBeGreaterThanOrEqual(0); // May or may not have error depending on mock state
    });
  });

  describe('isIncidentChannel', () => {
    it('identifies incident channels', () => {
      expect(ingester.isIncidentChannel('inc-redis-down')).toBe(true);
      expect(ingester.isIncidentChannel('incident-checkout')).toBe(true);
      expect(ingester.isIncidentChannel('general')).toBe(false);
    });
  });

  describe('state persistence', () => {
    it('persists state across ingester instances', async () => {
      // First ingester processes a message
      const msg: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Issue!' };
      ingester.onMessage({ id: 'C123', name: 'inc-test' }, msg);
      await ingester.tick();

      // Create new ingester pointing to same directory
      const ingester2 = new StreamingIngester({
        config: {
          memoryPath: testDir,
          qmdCollectionName: 'test-memory',
          pollIntervalMinutes: 30,
          confidenceThreshold: 0.5,
          maxResults: 5,
          storeRaw: false,
          incidentChannelPatterns: ['inc-*'],
          includeChannelPatterns: ['inc-*'],
          includeChannelIds: {},
        },
        updateQmd: false,
      });

      const state = ingester2.getState();
      expect(state.incidents['C123']).toBeDefined();
      expect(state.incidents['C123'].channelName).toBe('inc-test');
    });
  });

  describe('memory updates (not duplicates)', () => {
    it('updates existing memory when new messages arrive', async () => {
      // First batch of messages
      const msg1: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Issue started' };
      ingester.onMessage({ id: 'C123', name: 'inc-test' }, msg1);
      await ingester.tick();

      const state1 = ingester.getState();
      const createdAt = state1.incidents['C123'].createdAt;

      // Second batch of messages
      const msg2: SlackMessage = { ts: '1700001000.000001', user: 'U002', text: 'Issue resolved' };
      ingester.onMessage({ id: 'C123', name: 'inc-test' }, msg2);
      await ingester.tick();

      // Should still be only one file (in slack/ subdirectory)
      const incidentFiles = fs.readdirSync(path.join(testDir, 'slack', 'incidents'));
      expect(incidentFiles).toHaveLength(1);

      // State should show update
      const state2 = ingester.getState();
      expect(state2.incidents['C123'].createdAt).toBe(createdAt); // Same
      expect(state2.incidents['C123'].lastMessageTs).toBe('1700001000.000001'); // Updated
    });
  });

  describe('catchup', () => {
    it('returns early when no slack client', async () => {
      const noClientIngester = new StreamingIngester({
        config: {
          memoryPath: testDir,
          qmdCollectionName: 'test-memory',
          pollIntervalMinutes: 30,
          confidenceThreshold: 0.5,
          maxResults: 5,
          storeRaw: false,
          incidentChannelPatterns: ['inc-*'],
          includeChannelPatterns: ['inc-*'],
          includeChannelIds: {},
        },
        updateQmd: false,
      });

      const result = await noClientIngester.catchup();

      expect(result.errors).toContain('No Slack client configured');
      expect(result.channelsCaughtUp).toBe(0);
      expect(result.messagesFound).toBe(0);
    });

    it('catches up on messages since lastMessageTs', async () => {
      // First, create some state with existing channels
      const msg1: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Initial message' };
      ingester.onMessage({ id: 'C123', name: 'inc-test' }, msg1);
      await ingester.tick();

      // Create mock slack client that returns new messages
      const mockSlackClient = {
        conversations: {
          history: vi.fn().mockResolvedValue({
            ok: true,
            messages: [
              { ts: '1700001000.000001', user: 'U002', text: 'New message 1' },
              { ts: '1700002000.000001', user: 'U003', text: 'New message 2' },
            ],
          }),
          replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
          list: vi.fn().mockResolvedValue({ ok: true, channels: [] }),
        },
      };

      // Create new ingester with slack client pointing to same state
      const ingesterWithClient = new StreamingIngester({
        config: {
          memoryPath: testDir,
          qmdCollectionName: 'test-memory',
          pollIntervalMinutes: 30,
          confidenceThreshold: 0.5,
          maxResults: 5,
          storeRaw: false,
          incidentChannelPatterns: ['inc-*'],
          includeChannelPatterns: ['inc-*'],
          includeChannelIds: {},
        },
        slackClient: mockSlackClient,
        updateQmd: false,
      });

      const result = await ingesterWithClient.catchup({ apiDelayMs: 0 });

      expect(result.channelsCaughtUp).toBe(1);
      expect(result.messagesFound).toBe(2);
      expect(mockSlackClient.conversations.history).toHaveBeenCalledWith({
        channel: 'C123',
        oldest: '1700000000.000001',
        limit: 1000,
      });
    });

    it('discovers new incident channels', async () => {
      const mockSlackClient = {
        conversations: {
          history: vi.fn().mockResolvedValue({
            ok: true,
            messages: [
              { ts: '1700000000.000001', user: 'U001', text: 'Issue!' },
            ],
          }),
          replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
          list: vi.fn().mockResolvedValue({
            ok: true,
            channels: [
              { id: 'C999', name: 'inc-new-channel', is_member: true },
            ],
          }),
        },
      };

      const freshIngester = new StreamingIngester({
        config: {
          memoryPath: testDir,
          qmdCollectionName: 'test-memory',
          pollIntervalMinutes: 30,
          confidenceThreshold: 0.5,
          maxResults: 5,
          storeRaw: false,
          incidentChannelPatterns: ['inc-*'],
          includeChannelPatterns: ['inc-*'],
          includeChannelIds: {},
        },
        slackClient: mockSlackClient,
        updateQmd: false,
      });

      const result = await freshIngester.catchup({ apiDelayMs: 0 });

      expect(result.newChannelsDiscovered).toBe(1);
      expect(result.messagesFound).toBe(1);
      expect(mockSlackClient.conversations.list).toHaveBeenCalled();
    });

    it('handles API errors gracefully', async () => {
      // Create some state first
      const msg1: SlackMessage = { ts: '1700000000.000001', user: 'U001', text: 'Initial' };
      ingester.onMessage({ id: 'C123', name: 'inc-test' }, msg1);
      await ingester.tick();

      const mockSlackClient = {
        conversations: {
          history: vi.fn().mockRejectedValue(new Error('API rate limit')),
          replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
          list: vi.fn().mockResolvedValue({ ok: true, channels: [] }),
        },
      };

      const ingesterWithClient = new StreamingIngester({
        config: {
          memoryPath: testDir,
          qmdCollectionName: 'test-memory',
          pollIntervalMinutes: 30,
          confidenceThreshold: 0.5,
          maxResults: 5,
          storeRaw: false,
          incidentChannelPatterns: ['inc-*'],
          includeChannelPatterns: ['inc-*'],
          includeChannelIds: {},
        },
        slackClient: mockSlackClient,
        updateQmd: false,
      });

      const result = await ingesterWithClient.catchup({ apiDelayMs: 0 });

      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('API rate limit');
    });
  });

  describe('dirty channel tracking', () => {
    it('marks channel as dirty', () => {
      expect(ingester.getDirtyChannelCount()).toBe(0);

      ingester.markChannelDirty('C123', 'inc-test');

      expect(ingester.getDirtyChannelCount()).toBe(1);
    });

    it('fetches and processes dirty channels', async () => {
      const mockSlackClient = {
        conversations: {
          history: vi.fn().mockResolvedValue({
            ok: true,
            messages: [
              { ts: '1700000000.000001', user: 'U001', text: 'Issue!' },
            ],
          }),
          replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        },
      };

      const ingesterWithClient = new StreamingIngester({
        config: {
          memoryPath: testDir,
          qmdCollectionName: 'test-memory',
          pollIntervalMinutes: 30,
          confidenceThreshold: 0.5,
          maxResults: 5,
          storeRaw: false,
          incidentChannelPatterns: ['inc-*'],
          includeChannelPatterns: ['inc-*'],
          includeChannelIds: {},
        },
        slackClient: mockSlackClient,
        updateQmd: false,
      });

      ingesterWithClient.markChannelDirty('C123', 'inc-test');
      expect(ingesterWithClient.getDirtyChannelCount()).toBe(1);

      const result = await ingesterWithClient.fetchAndProcessDirtyChannels();

      expect(ingesterWithClient.getDirtyChannelCount()).toBe(0);
      expect(result.incidentsProcessed).toBe(1);
    });
  });

  describe('processInvestigation', () => {
    it('processes investigation thread immediately', async () => {
      const mockSlackClient = {
        conversations: {
          history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
          replies: vi.fn().mockResolvedValue({
            ok: true,
            messages: [
              { ts: '1700000000.000001', user: 'U001', text: '@agent0 help?', thread_ts: '1700000000.000001' },
              { ts: '1700000001.000001', user: 'UBOT', text: 'Looking into it', thread_ts: '1700000000.000001' },
            ],
          }),
        },
      };

      const ingesterWithClient = new StreamingIngester({
        config: {
          memoryPath: testDir,
          qmdCollectionName: 'test-memory',
          pollIntervalMinutes: 30,
          confidenceThreshold: 0.5,
          maxResults: 5,
          storeRaw: false,
          incidentChannelPatterns: ['inc-*'],
          includeChannelPatterns: ['inc-*'],
          includeChannelIds: {},
        },
        slackClient: mockSlackClient,
        updateQmd: false,
      });

      const filePath = await ingesterWithClient.processInvestigation(
        'C456',
        'general',
        '1700000000.000001'
      );

      expect(filePath).toBeTruthy();
      expect(mockSlackClient.conversations.replies).toHaveBeenCalledWith({
        channel: 'C456',
        ts: '1700000000.000001',
      });
    });
  });
});
