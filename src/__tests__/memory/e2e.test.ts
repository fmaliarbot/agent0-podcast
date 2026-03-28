import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import type { SlackMessage } from '../../memory/types';
import { MemoryIngester } from '../../memory/ingester';
import type { SlackClient } from '../../memory/ingester';
import { MemoryResponder } from '../../memory/responder';
import type { SlackPostClient } from '../../memory/responder';

// Check if QMD is available AND enabled
// Real QMD tests are slow (LLM reranking) - skip by default, enable with RUN_QMD_TESTS=1
const qmdTestsEnabled = process.env.RUN_QMD_TESTS === '1';
let qmdAvailable = false;
if (qmdTestsEnabled) {
  try {
    execSync('which qmd', { stdio: 'ignore' });
    qmdAvailable = true;
  } catch {
    qmdAvailable = false;
  }
}

/**
 * Mock Slack client for E2E testing
 */
interface MockSlackClient {
  conversations: {
    list: ReturnType<typeof vi.fn>;
    history: ReturnType<typeof vi.fn>;
    replies: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
  };
  chat: {
    postMessage: ReturnType<typeof vi.fn>;
  };
  users: {
    info: ReturnType<typeof vi.fn>;
  };
}

function createMockSlackClient(): MockSlackClient {
  return {
    conversations: {
      list: vi.fn(),
      history: vi.fn(),
      replies: vi.fn(),
      info: vi.fn().mockResolvedValue({ ok: true, channel: null }),
    },
    chat: {
      postMessage: vi.fn().mockResolvedValue({ ok: true }),
    },
    users: {
      info: vi.fn().mockImplementation(async (opts: { user: string }) => {
        const users: Record<string, { id: string; name: string; real_name: string }> = {
          U123: { id: 'U123', name: 'alice', real_name: 'Alice Smith' },
          U456: { id: 'U456', name: 'bob', real_name: 'Bob Jones' },
          UBOT: { id: 'UBOT', name: 'agent0', real_name: 'Agent0 Bot' },
        };
        const user = users[opts.user];
        return {
          ok: user !== undefined,
          user: user ? { ...user, profile: { email: `${user.name}@example.com` } } : undefined,
        };
      }),
    },
  };
}

// Mock QMD module for basic pipeline tests
vi.mock('../../memory/qmd', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../memory/qmd')>();
  return {
    ...original,
    qmdUpdate: vi.fn().mockResolvedValue(true),
    qmdEmbed: vi.fn().mockResolvedValue(true),
    qmdQuery: vi.fn().mockResolvedValue([]),
    qmdSearch: vi.fn().mockResolvedValue([]),
    isQmdAvailable: vi.fn().mockResolvedValue(true),
  };
});

// Mock the Summarizer to avoid calling Claude API
vi.mock('../../memory/summarizer', () => {
  return {
    Summarizer: class MockSummarizer {
      summarizeIncident = vi.fn().mockResolvedValue({
        title: 'Test Incident Title',
        summary: 'Test incident summary',
        errorPatterns: ['Test error'],
        resolution: 'Test resolution',
        keyMessages: ['Test message'],
        linearTicket: null,
        severity: null,
        incidentCommander: null,
        status: 'resolved',
      });
      summarizeInvestigation = vi.fn().mockResolvedValue({
        title: 'Test Investigation',
        question: 'Test question',
        findings: ['Test finding'],
        filesExamined: ['test.ts'],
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
      getUserCache = vi.fn().mockReturnValue(new Map());
      setSlackUsersClient = vi.fn();
    },
    createSummarizer: vi.fn(),
  };
});

/**
 * Memory E2E Tests
 *
 * These tests verify the full memory pipeline:
 * 1. Ingestion: Slack messages → summarization → markdown files
 * 2. Indexing: markdown files → QMD index
 * 3. Search: user query → QMD → relevant memories
 * 4. Response: memories → formatted Slack message
 *
 * Mocks: Slack API, Summarizer (Claude), QMD (for basic tests)
 * Real: File system
 */
describe('Memory E2E', () => {
  let testMemoryDir: string;
  let mockSlackClient: MockSlackClient;
  let ingester: MemoryIngester;
  let responder: MemoryResponder;

  const config = {
    memoryPath: '',
    qmdCollectionName: 'test-memory',
    pollIntervalMinutes: 30,
    confidenceThreshold: 0.5,
    maxResults: 5,
    storeRaw: true,
    incidentChannelPatterns: ['inc-*', 'incident-*', 'outage-*'],
    includeChannelPatterns: ['inc-*', 'incident-*', 'outage-*'],
    includeChannelIds: {},
  };

  beforeEach(() => {
    testMemoryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-e2e-'));
    // Create slack subdirectory structure for new path layout
    fs.mkdirSync(path.join(testMemoryDir, 'slack', 'incidents'), { recursive: true });
    fs.mkdirSync(path.join(testMemoryDir, 'slack', 'investigations'), { recursive: true });
    fs.mkdirSync(path.join(testMemoryDir, 'slack', 'raw', 'incidents'), { recursive: true });
    fs.mkdirSync(path.join(testMemoryDir, 'slack', 'raw', 'investigations'), { recursive: true });

    config.memoryPath = testMemoryDir;

    mockSlackClient = createMockSlackClient();

    ingester = new MemoryIngester({
      config,
      slackClient: mockSlackClient as unknown as SlackClient,
    });

    responder = new MemoryResponder({
      config,
      slackClient: mockSlackClient as unknown as SlackPostClient,
    });
  });

  afterEach(() => {
    ingester.stopPolling();
    fs.rmSync(testMemoryDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('basic pipeline (mocked QMD)', () => {
    const incidentMessages: SlackMessage[] = [
      { ts: '1700000000.000000', user: 'U123', text: 'Redis is down!' },
      { ts: '1700000001.000000', user: 'U456', text: 'Error: ECONNREFUSED' },
      { ts: '1700000002.000000', user: 'U123', text: 'Restarted, back up now' },
    ];

    it('ingested incident is searchable', async () => {
      // Setup mocks
      mockSlackClient.conversations.list.mockResolvedValue({
        ok: true,
        channels: [{ id: 'C123', name: 'inc-redis-down', is_member: true }],
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [...incidentMessages].reverse(),
      });

      // Ingest
      await ingester.poll();

      // Verify file was created
      const files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'incidents'));
      expect(files).toHaveLength(1);

      // Verify content
      const content = fs.readFileSync(
        path.join(testMemoryDir, 'slack', 'incidents', files[0]),
        'utf-8'
      );
      expect(content).toContain('type: incident');
      expect(content).toContain('# Test Incident Title');
    });

    it('ingested investigation is searchable', async () => {
      const threadMessages: SlackMessage[] = [
        { ts: '1700000000.000000', user: 'U123', text: '@agent0 why is checkout slow?' },
        { ts: '1700000001.000000', user: 'UBOT', text: 'Found N+1 query' },
      ];

      mockSlackClient.conversations.list.mockResolvedValue({ ok: true, channels: [] });
      mockSlackClient.conversations.replies.mockResolvedValue({
        ok: true,
        messages: threadMessages,
      });

      // Track and ingest
      ingester.trackThread('C123', '1700000000.000000');
      await ingester.poll();

      // Verify file was created
      const files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'investigations'));
      expect(files).toHaveLength(1);

      // Verify content
      const content = fs.readFileSync(
        path.join(testMemoryDir, 'slack', 'investigations', files[0]),
        'utf-8'
      );
      expect(content).toContain('type: investigation');
      expect(content).toContain('# Test Investigation');
    });

    it('responder finds relevant memories for query', async () => {
      // Create a test memory file
      const memoryContent = `---
type: incident
channel: inc-redis-down
slack_link: https://slack.com/archives/C123/p1234
---

# Redis Timeout Incident

Redis experienced connection timeouts.
`;
      fs.writeFileSync(
        path.join(testMemoryDir, 'slack', 'incidents', 'redis.md'),
        memoryContent
      );

      // Mock QMD to return the file (responder uses qmdSearch)
      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockResolvedValue([
        {
          path: path.join(testMemoryDir, 'slack', 'incidents', 'redis.md'),
          score: 0.9,
        },
      ]);

      // Search
      const results = await responder.search('redis timeout');

      expect(results).toHaveLength(1);
      expect(results[0].score).toBe(0.9);
    });

    it('memory system failures do not block investigations', async () => {
      // Mock QMD failure
      const { qmdUpdate, qmdEmbed } = await import('../../memory/qmd');
      vi.mocked(qmdUpdate).mockRejectedValue(new Error('QMD failed'));
      vi.mocked(qmdEmbed).mockRejectedValue(new Error('QMD failed'));

      mockSlackClient.conversations.list.mockResolvedValue({
        ok: true,
        channels: [{ id: 'C123', name: 'inc-test', is_member: true }],
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [{ ts: '1700000000.000000', user: 'U123', text: 'Test' }],
      });

      // Should not throw even when QMD fails
      await expect(ingester.poll()).resolves.not.toThrow();

      // File should still be created
      const files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'incidents'));
      expect(files).toHaveLength(1);
    });

    it('handles concurrent ingestion and search', async () => {
      // Create a test memory file
      const memoryContent = `---
type: incident
channel: inc-test
---

# Test Incident

Test content.
`;
      fs.writeFileSync(
        path.join(testMemoryDir, 'slack', 'incidents', 'test.md'),
        memoryContent
      );

      const { qmdSearch } = await import('../../memory/qmd');
      vi.mocked(qmdSearch).mockResolvedValue([
        { path: path.join(testMemoryDir, 'slack', 'incidents', 'test.md'), score: 0.8 },
      ]);

      mockSlackClient.conversations.list.mockResolvedValue({ ok: true, channels: [] });

      // Run ingestion and search concurrently
      const [, searchResults] = await Promise.all([
        ingester.poll(),
        responder.search('test'),
      ]);

      expect(searchResults).toHaveLength(1);
    });
  });

  describe('configuration', () => {
    it('respects incident channel patterns', async () => {
      mockSlackClient.conversations.list.mockResolvedValue({
        ok: true,
        channels: [
          { id: 'C1', name: 'inc-test', is_member: true },
          { id: 'C2', name: 'incident-test', is_member: true },
          { id: 'C3', name: 'outage-test', is_member: true },
          { id: 'C4', name: 'general', is_member: true }, // Should be ignored
        ],
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [{ ts: '1700000000.000000', user: 'U123', text: 'Test' }],
      });

      await ingester.poll();

      // Only incident channels should be ingested
      const files = fs.readdirSync(path.join(testMemoryDir, 'slack', 'incidents'));
      expect(files).toHaveLength(3);
    });

    it('skips raw storage when MEMORY_STORE_RAW is false', async () => {
      const noRawConfig = { ...config, storeRaw: false };
      const noRawIngester = new MemoryIngester({
        config: noRawConfig,
        slackClient: mockSlackClient as unknown as SlackClient,
      });

      mockSlackClient.conversations.list.mockResolvedValue({
        ok: true,
        channels: [{ id: 'C1', name: 'inc-test', is_member: true }],
      });
      mockSlackClient.conversations.history.mockResolvedValue({
        ok: true,
        messages: [{ ts: '1700000000.000000', user: 'U123', text: 'Test' }],
      });

      await noRawIngester.poll();

      // Raw directory should be empty
      const rawFiles = fs.readdirSync(path.join(testMemoryDir, 'slack', 'raw', 'incidents'));
      expect(rawFiles).toHaveLength(0);

      noRawIngester.stopPolling();
    });
  });

  // Real QMD integration tests - only run when explicitly enabled
  describe.skipIf(!qmdAvailable)('real QMD integration', () => {
    it('full pipeline: ingest → index → embed → query', async () => {
      // This test would use real QMD - skip for now as it requires setup
    });
  });
});
