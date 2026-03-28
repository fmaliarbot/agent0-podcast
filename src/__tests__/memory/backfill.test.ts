import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { MemoryBackfill, type BackfillSlackClient } from '../../memory/backfill';
import { loadBackfillState, getBackfillStats } from '../../memory/backfill-state';
import type { MemoryConfig, SlackChannel, SlackMessage } from '../../memory/types';

// Mock QMD
vi.mock('../../memory/qmd', () => ({
  qmdUpdate: vi.fn().mockResolvedValue(true),
  qmdEmbed: vi.fn().mockResolvedValue(true),
  isEmbedEnabled: vi.fn().mockReturnValue(false),
}));

// Mock the Summarizer to avoid calling Claude API
vi.mock('../../memory/summarizer', () => {
  return {
    Summarizer: class MockSummarizer {
      summarizeIncident = vi.fn().mockResolvedValue({
        title: 'Redis Connection Pool Exhaustion',
        summary: 'Checkout timeouts caused by Redis pool exhaustion',
        errorPatterns: ['Redis pool exhausted', 'TimeoutError'],
        resolution: 'Increased pool size',
        keyMessages: ['Redis pool exhausted', 'Increased pool size, deployed fix'],
        linearTicket: 'INC-123',
        severity: 'SEV-2',
        incidentCommander: 'John Doe',
        status: 'resolved',
      });
      summarizeThread = vi.fn().mockResolvedValue({
        title: 'Thread Summary',
        summary: 'A discussion thread',
        topic: 'Topic',
        keyPoints: [],
        people: [],
        actionItems: [],
        keyMessages: [],
      });
      resolveUsersInMessages = vi.fn().mockImplementation((msgs) => msgs);
      getUserCache = vi.fn().mockReturnValue(new Map([
        ['U001', { id: 'U001', name: 'alice', real_name: 'Alice Smith' }],
        ['U002', { id: 'U002', name: 'bob', real_name: 'Bob Jones' }],
      ]));
      setSlackUsersClient = vi.fn();
    },
    createSummarizer: vi.fn(),
  };
});

describe('MemoryBackfill', () => {
  let testDir: string;
  let mockSlackClient: BackfillSlackClient;
  let testConfig: MemoryConfig;

  // Sample channels
  const incidentChannels: SlackChannel[] = [
    { id: 'C001', name: 'incident-checkout-jan', is_member: true },
    { id: 'C002', name: 'incident-login-feb', is_member: true },
    { id: 'C003', name: 'inc-redis-outage', is_member: true },
  ];

  const nonIncidentChannels: SlackChannel[] = [
    { id: 'C100', name: 'general', is_member: true },
    { id: 'C101', name: 'engineering', is_member: true },
  ];

  // Sample messages
  const sampleMessages: SlackMessage[] = [
    { ts: '1705320000.000001', user: 'U001', text: 'Checkout is timing out' },
    { ts: '1705320100.000002', user: 'U002', text: 'Looking into it' },
    { ts: '1705320200.000003', user: 'U001', text: 'Redis pool exhausted' },
    { ts: '1705320300.000004', user: 'U002', text: 'Increased pool size, deployed fix' },
  ];

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-test-'));

    testConfig = {
      memoryPath: testDir,
      qmdCollectionName: 'test-memory',
      pollIntervalMinutes: 30,
      confidenceThreshold: 0.5,
      maxResults: 5,
      storeRaw: true,
      incidentChannelPatterns: ['incident-*', 'inc-*'],
      includeChannelPatterns: ['incident-*', 'inc-*'],
      includeChannelIds: {},
    };

    // Create mock Slack client
    mockSlackClient = {
      conversations: {
        list: vi.fn().mockImplementation(async () => {
          const allChannels = [...incidentChannels, ...nonIncidentChannels];
          return {
            ok: true,
            channels: allChannels,
            response_metadata: { next_cursor: undefined },
          };
        }),
        join: vi.fn().mockImplementation(async (opts) => {
          const channel = [...incidentChannels, ...nonIncidentChannels].find(
            (c) => c.id === opts.channel
          );
          return {
            ok: true,
            channel: channel ? { ...channel, is_member: true } : undefined,
          };
        }),
        history: vi.fn().mockImplementation(async () => {
          return {
            ok: true,
            messages: [...sampleMessages].reverse(), // API returns reverse chronological
            response_metadata: { next_cursor: undefined },
          };
        }),
        info: vi.fn().mockImplementation(async (opts) => {
          const channel = [...incidentChannels, ...nonIncidentChannels].find(
            (c) => c.id === opts.channel
          );
          return {
            ok: channel !== undefined,
            channel,
          };
        }),
      },
      users: {
        info: vi.fn().mockImplementation(async (opts) => {
          const users: Record<string, { id: string; name: string; real_name: string }> = {
            U001: { id: 'U001', name: 'alice', real_name: 'Alice Smith' },
            U002: { id: 'U002', name: 'bob', real_name: 'Bob Jones' },
          };
          const user = users[opts.user];
          return {
            ok: user !== undefined,
            user: user ? { ...user, profile: { email: `${user.name}@example.com` } } : undefined,
          };
        }),
      },
    };
  });

  afterEach(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    vi.clearAllMocks();
  });

  describe('discoverIncidentChannels', () => {
    it('discovers channels matching incident patterns', async () => {
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0, // No delay in tests
      });

      const channels = await backfill.discoverIncidentChannels();

      expect(channels).toHaveLength(3);
      expect(channels.map((c) => c.name)).toContain('incident-checkout-jan');
      expect(channels.map((c) => c.name)).toContain('incident-login-feb');
      expect(channels.map((c) => c.name)).toContain('inc-redis-outage');
      expect(channels.map((c) => c.name)).not.toContain('general');
    });

    it('handles pagination', async () => {
      let callCount = 0;
      mockSlackClient.conversations.list = vi.fn().mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          return {
            ok: true,
            channels: [incidentChannels[0]],
            response_metadata: { next_cursor: 'cursor1' },
          };
        }
        return {
          ok: true,
          channels: [incidentChannels[1]],
          response_metadata: { next_cursor: undefined },
        };
      });

      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const channels = await backfill.discoverIncidentChannels();

      expect(callCount).toBe(2);
      expect(channels).toHaveLength(2);
    });

    it('filters by pattern correctly', async () => {
      testConfig.incidentChannelPatterns = ['inc-*']; // Only inc- prefix

      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const channels = await backfill.discoverIncidentChannels();

      expect(channels).toHaveLength(1);
      expect(channels[0].name).toBe('inc-redis-outage');
    });
  });

  describe('runBackfill - full mode', () => {
    it('backfills all incident channels', async () => {
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const result = await backfill.runBackfill();

      expect(result.success).toBe(true);
      expect(result.channelsDiscovered).toBe(3);
      expect(result.channelsProcessed).toBe(3);
      expect(result.messagesIngested).toBe(12); // 4 messages * 3 channels

      // Check markdown files were created
      const incidentsDir = path.join(testDir, 'slack', 'incidents');
      const files = fs.readdirSync(incidentsDir);
      expect(files).toHaveLength(3);
    });

    it('creates state file with progress', async () => {
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      await backfill.runBackfill();

      const state = loadBackfillState(testDir);
      expect(Object.keys(state.channels)).toHaveLength(3);
      expect(state.channels['C001'].status).toBe('complete');
      expect(state.channels['C001'].messageCount).toBe(4);
    });

    it('stores raw JSON when configured', async () => {
      const backfill = new MemoryBackfill({
        config: { ...testConfig, storeRaw: true },
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      await backfill.runBackfill();

      const rawDir = path.join(testDir, 'slack', 'raw', 'incidents');
      const files = fs.readdirSync(rawDir);
      expect(files.length).toBeGreaterThan(0);
    });
  });

  describe('runBackfill - single channel mode', () => {
    it('backfills only the specified channel by name', async () => {
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const result = await backfill.runBackfill({ channel: 'incident-checkout-jan' });

      expect(result.success).toBe(true);
      expect(result.channelsProcessed).toBe(1);
      expect(result.messagesIngested).toBe(4);
    });

    it('backfills only the specified channel by ID', async () => {
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const result = await backfill.runBackfill({ channel: 'C001' });

      expect(result.success).toBe(true);
      expect(result.channelsProcessed).toBe(1);
    });

    it('reports error for unknown channel', async () => {
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const result = await backfill.runBackfill({ channel: 'unknown-channel' });

      expect(result.success).toBe(false);
      expect(result.errors).toContain('Channel not found: unknown-channel');
    });
  });

  describe('runBackfill - incremental mode', () => {
    it('only fetches new messages since last backfill', async () => {
      // First, do a full backfill
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      await backfill.runBackfill();

      // Reset history mock to return no new messages
      mockSlackClient.conversations.history = vi.fn().mockResolvedValue({
        ok: true,
        messages: [],
        response_metadata: { next_cursor: undefined },
      });

      // Run incremental
      const result = await backfill.runBackfill({ incremental: true });

      expect(result.channelsProcessed).toBe(3);
      expect(result.messagesIngested).toBe(0); // No new messages
    });

    it('passes oldest timestamp to history API', async () => {
      // First backfill
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      await backfill.runBackfill();

      // Reset and track calls
      const historyCalls: Array<{ oldest?: string }> = [];
      mockSlackClient.conversations.history = vi.fn().mockImplementation(async (opts) => {
        historyCalls.push({ oldest: opts.oldest });
        return {
          ok: true,
          messages: [],
          response_metadata: { next_cursor: undefined },
        };
      });

      // Incremental backfill
      await backfill.runBackfill({ incremental: true });

      // Should pass oldest timestamp for each channel
      expect(historyCalls.length).toBeGreaterThan(0);
      expect(historyCalls[0].oldest).toBeDefined();
    });
  });

  describe('runBackfill - dry run mode', () => {
    it('discovers but does not ingest', async () => {
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const result = await backfill.runBackfill({ dryRun: true });

      expect(result.success).toBe(true);
      expect(result.channelsDiscovered).toBe(3);
      expect(result.channelsProcessed).toBe(0);
      expect(result.messagesIngested).toBe(0);

      // No files should be created (directories may exist but should be empty)
      const incidentsDir = path.join(testDir, 'slack', 'incidents');
      if (fs.existsSync(incidentsDir)) {
        const files = fs.readdirSync(incidentsDir);
        expect(files.length).toBe(0);
      }
    });
  });

  describe('runBackfill - since option', () => {
    it('only fetches messages after since timestamp', async () => {
      const historyCalls: Array<{ oldest?: string }> = [];
      mockSlackClient.conversations.history = vi.fn().mockImplementation(async (opts) => {
        historyCalls.push({ oldest: opts.oldest });
        return {
          ok: true,
          messages: [...sampleMessages].reverse(),
          response_metadata: { next_cursor: undefined },
        };
      });

      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      await backfill.runBackfill({ since: '1705320000.000000' });

      // All history calls should include the since timestamp
      expect(historyCalls.length).toBeGreaterThan(0);
      for (const call of historyCalls) {
        expect(call.oldest).toBe('1705320000.000000');
      }
    });
  });

  describe('runBackfill - error handling', () => {
    it('continues after individual channel failure', async () => {
      let callCount = 0;
      mockSlackClient.conversations.history = vi.fn().mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          throw new Error('API Error');
        }
        return {
          ok: true,
          messages: [...sampleMessages].reverse(),
          response_metadata: { next_cursor: undefined },
        };
      });

      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const result = await backfill.runBackfill();

      expect(result.success).toBe(false);
      expect(result.errors.length).toBe(1);
      expect(result.channelsProcessed).toBe(2); // 2 succeeded
    });

    it('marks failed channels as error in state', async () => {
      mockSlackClient.conversations.history = vi.fn().mockRejectedValue(new Error('API Error'));

      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      await backfill.runBackfill();

      const state = loadBackfillState(testDir);
      expect(state.channels['C001'].status).toBe('error');
      expect(state.channels['C001'].error).toBe('API Error');
    });
  });

  describe('getStats', () => {
    it('returns statistics from state file', async () => {
      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      await backfill.runBackfill();

      const stats = backfill.getStats();

      expect(stats.total).toBe(3);
      expect(stats.complete).toBe(3);
      expect(stats.totalMessages).toBe(12);
    });
  });

  describe('auto-join channels', () => {
    it('joins matching channels bot is not a member of', async () => {
      // Make one channel not a member
      const channelsWithNonMember = [
        ...incidentChannels.slice(0, 2),
        { ...incidentChannels[2], is_member: false },
      ];

      mockSlackClient.conversations.list = vi.fn().mockResolvedValue({
        ok: true,
        channels: [...channelsWithNonMember, ...nonIncidentChannels],
        response_metadata: { next_cursor: undefined },
      });

      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const channels = await backfill.discoverIncidentChannels(true);

      // Should have joined the non-member channel
      expect(mockSlackClient.conversations.join).toHaveBeenCalledWith({ channel: 'C003' });
      expect(channels).toHaveLength(3);
    });

    it('does not join channels when joinChannels is false', async () => {
      const channelsWithNonMember = [
        ...incidentChannels.slice(0, 2),
        { ...incidentChannels[2], is_member: false },
      ];

      mockSlackClient.conversations.list = vi.fn().mockResolvedValue({
        ok: true,
        channels: [...channelsWithNonMember, ...nonIncidentChannels],
        response_metadata: { next_cursor: undefined },
      });

      const backfill = new MemoryBackfill({
        config: testConfig,
        slackClient: mockSlackClient,
        rateLimitDelayMs: 0,
      });

      const channels = await backfill.discoverIncidentChannels(false);

      expect(mockSlackClient.conversations.join).not.toHaveBeenCalled();
      expect(channels).toHaveLength(2); // Only member channels
    });
  });
});
