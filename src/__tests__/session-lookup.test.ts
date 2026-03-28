import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  findSession,
  findSessionByThread,
  findAllSessions,
  findCodingSession,
  findCodingSessionByThread,
  updateSessionMetadata,
  getSessionsDir,
} from '../daemon/session-lookup';
import type { InvestigationMetadata, CoordinatorMetadata, CodingSessionMetadata } from '../nats/types';

// Helper to create minimal CodingSessionMetadata for tests
function createTestCodingMetadata(overrides: Partial<CodingSessionMetadata> & {
  sessionId: string;
  shortId: string;
  parentSessionId: string;
  repo: string;
}): CodingSessionMetadata {
  return {
    type: 'coding',
    provider: 'claude',
    providerSessionId: overrides.sessionId,
    branch: 'agent0/test-branch',
    status: 'running',
    slackChannel: 'C-AGENT0-CODING',
    slackThreadTs: '1234567890.123456',
    originalChannel: 'C-ORIGINAL',
    originalThreadTs: '1234567890.000000',
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('session-lookup', () => {
  let testSessionDir: string;
  let originalEnv: string | undefined;

  beforeEach(() => {
    // Create a temporary base directory for testing
    // getSessionsDir() appends /sessions to WORKTREE_BASE_PATH
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-test-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    originalEnv = process.env.WORKTREE_BASE_PATH;
    process.env.WORKTREE_BASE_PATH = baseDir;  // getSessionsDir() will append /sessions
  });

  afterEach(() => {
    // Clean up
    if (originalEnv !== undefined) {
      process.env.WORKTREE_BASE_PATH = originalEnv;
    } else {
      delete process.env.WORKTREE_BASE_PATH;
    }

    // Remove test directory (parent of sessions dir)
    const baseDir = path.dirname(testSessionDir);
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  describe('findSession', () => {
    it('returns undefined for non-existent session', async () => {
      const result = await findSession('non-existent-session-id');
      expect(result).toBeUndefined();
    });

    it('finds investigation session by session ID', async () => {
      // Create a test investigation worktree
      const sessionId = 'test-session-' + Date.now();
      const shortId = sessionId.substring(0, 8);
      const worktreePath = path.join(testSessionDir, `investigation-${shortId}`);

      fs.mkdirSync(worktreePath, { recursive: true });

      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'test-bot',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      const result = await findSession(sessionId);

      expect(result).toBeDefined();
      expect(result?.worktreePath).toBe(worktreePath);
      expect(result?.metadata.type).toBe('investigation');
      // Type narrow to access sessionId
      if (result?.metadata.type === 'investigation') {
        expect(result.metadata.sessionId).toBe(sessionId);
      }
    });

    it('finds coordinator session by session ID', async () => {
      const sessionId = 'coord-session-' + Date.now();
      const shortId = sessionId.substring(6, 14); // coord- prefix
      const worktreePath = path.join(testSessionDir, `plans-${shortId}`);

      fs.mkdirSync(worktreePath, { recursive: true });

      const metadata: CoordinatorMetadata = {
        type: 'coordinator',
        sessionId,
        shortId,
        parentSessionId: 'parent-inv-123',
        childSessions: [],
        status: 'planning',
        botId: 'test-bot',
        slackChannel: 'C12345',
        slackThreadTs: '1234567890.123456',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      const result = await findSession(sessionId);

      expect(result).toBeDefined();
      expect(result?.worktreePath).toBe(worktreePath);
      expect(result?.metadata.type).toBe('coordinator');
    });
  });

  describe('findSessionByThread', () => {
    it('returns undefined for non-existent thread', async () => {
      const result = await findSessionByThread('non-existent-thread');
      expect(result).toBeUndefined();
    });

    it('finds session by Slack thread timestamp', async () => {
      const sessionId = 'thread-session-' + Date.now();
      const shortId = sessionId.substring(0, 8);
      const threadTs = '1234567890.123456';
      const worktreePath = path.join(testSessionDir, `investigation-${shortId}`);

      fs.mkdirSync(worktreePath, { recursive: true });

      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'test-bot',
        slackThreadTs: threadTs,
        slackChannel: 'C12345',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      const result = await findSessionByThread(threadTs);

      expect(result).toBeDefined();
      // Type narrow to access sessionId
      if (result?.metadata.type === 'investigation') {
        expect(result.metadata.sessionId).toBe(sessionId);
      }
    });
  });

  describe('findAllSessions', () => {
    it('returns empty array when no sessions exist', async () => {
      const result = await findAllSessions('investigation');
      expect(result).toEqual([]);
    });

    it('finds all investigation sessions', async () => {
      // Create multiple investigation worktrees with unique short IDs
      for (let i = 1; i <= 3; i++) {
        const sessionId = `inv-ses${i}-${Date.now()}`;  // Make each short ID unique
        const shortId = sessionId.substring(0, 8);
        const worktreePath = path.join(testSessionDir, `investigation-${shortId}`);

        fs.mkdirSync(worktreePath, { recursive: true });

        const metadata: InvestigationMetadata = {
          type: 'investigation',
          sessionId,
          shortId,
          botId: 'test-bot',
          coordinators: [],
          activeCoordinatorId: null,
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        };

        fs.writeFileSync(
          path.join(worktreePath, '.agent0.json'),
          JSON.stringify(metadata, null, 2)
        );
      }

      const result = await findAllSessions('investigation');

      expect(result).toHaveLength(3);
      result.forEach(r => {
        expect(r.metadata.type).toBe('investigation');
      });
    });

    it('filters by session type', async () => {
      // Create one investigation
      const invSessionId = 'inv-' + Date.now();
      const invShortId = invSessionId.substring(0, 8);
      const invPath = path.join(testSessionDir, `investigation-${invShortId}`);
      fs.mkdirSync(invPath, { recursive: true });
      fs.writeFileSync(
        path.join(invPath, '.agent0.json'),
        JSON.stringify({
          type: 'investigation',
          sessionId: invSessionId,
          shortId: invShortId,
          botId: 'test-bot',
          coordinators: [],
          activeCoordinatorId: null,
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Create one coordinator
      const coordSessionId = 'coord-' + Date.now();
      const coordShortId = coordSessionId.substring(6, 14);
      const coordPath = path.join(testSessionDir, `plans-${coordShortId}`);
      fs.mkdirSync(coordPath, { recursive: true });
      fs.writeFileSync(
        path.join(coordPath, '.agent0.json'),
        JSON.stringify({
          type: 'coordinator',
          sessionId: coordSessionId,
          shortId: coordShortId,
          parentSessionId: invSessionId,
          childSessions: [],
          status: 'planning',
          botId: 'test-bot',
          slackChannel: 'C12345',
          slackThreadTs: '123.456',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      const investigations = await findAllSessions('investigation');
      expect(investigations).toHaveLength(1);
      expect(investigations[0].metadata.type).toBe('investigation');

      const coordinators = await findAllSessions('coordinator');
      expect(coordinators).toHaveLength(1);
      expect(coordinators[0].metadata.type).toBe('coordinator');
    });
  });

  describe('updateSessionMetadata', () => {
    it('updates existing metadata file', async () => {
      const sessionId = 'update-session-' + Date.now();
      const shortId = sessionId.substring(0, 8);
      const worktreePath = path.join(testSessionDir, `investigation-${shortId}`);

      fs.mkdirSync(worktreePath, { recursive: true });

      const originalMetadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'test-bot',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(originalMetadata, null, 2)
      );

      // Update the metadata
      await updateSessionMetadata(worktreePath, {
        slackThreadTs: '999.888',
        slackChannel: 'C99999',
      });

      // Read and verify
      const updatedContent = fs.readFileSync(
        path.join(worktreePath, '.agent0.json'),
        'utf-8'
      );
      const updatedMetadata = JSON.parse(updatedContent);

      expect(updatedMetadata.slackThreadTs).toBe('999.888');
      expect(updatedMetadata.slackChannel).toBe('C99999');
      expect(updatedMetadata.sessionId).toBe(sessionId);  // Original fields preserved
      // lastUsedAt should be a valid ISO timestamp
      expect(new Date(updatedMetadata.lastUsedAt).toISOString()).toBe(updatedMetadata.lastUsedAt);
    });
  });
});

describe('worktree metadata persistence', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-test-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('persists investigation metadata in worktree', async () => {
    const sessionId = 'persist-inv-' + Date.now();
    const shortId = sessionId.substring(0, 8);
    const worktreePath = path.join(testSessionDir, `investigation-${shortId}`);

    fs.mkdirSync(worktreePath, { recursive: true });

    // Simulate daemon writing metadata (as it does after investigation completes)
    const metadata: InvestigationMetadata = {
      type: 'investigation',
      sessionId,
      shortId,
      botId: 'daemon',
      coordinators: [],
      activeCoordinatorId: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    // Verify file exists and contains correct data
    const content = fs.readFileSync(path.join(worktreePath, '.agent0.json'), 'utf-8');
    const parsed = JSON.parse(content);

    expect(parsed.type).toBe('investigation');
    expect(parsed.sessionId).toBe(sessionId);
    expect(parsed.botId).toBe('daemon');
  });

  it('persists coordinator metadata in plans worktree', async () => {
    const sessionId = 'coord-persist-' + Date.now();
    const shortId = sessionId.substring(6, 14);
    const worktreePath = path.join(testSessionDir, `plans-${shortId}`);

    fs.mkdirSync(worktreePath, { recursive: true });

    // Simulate coordinator writing metadata (as it does after approval)
    const metadata: CoordinatorMetadata = {
      type: 'coordinator',
      sessionId,
      shortId,
      parentSessionId: 'parent-inv-123',
      childSessions: ['coding-abc12345', 'coding-def67890'],
      status: 'executing',
      botId: 'daemon',
      slackChannel: 'C12345',
      slackThreadTs: '1234.5678',
      ticket: {
        id: 'ticket-123',
        identifier: 'IRB-999',
        url: 'https://linear.app/...',
        title: 'Test ticket',
      },
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    // Verify file exists and contains correct data
    const content = fs.readFileSync(path.join(worktreePath, '.agent0.json'), 'utf-8');
    const parsed = JSON.parse(content);

    expect(parsed.type).toBe('coordinator');
    expect(parsed.sessionId).toBe(sessionId);
    expect(parsed.status).toBe('executing');
    expect(parsed.ticket?.identifier).toBe('IRB-999');
    expect(parsed.childSessions).toHaveLength(2);
  });
});

describe('findCodingSession', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-test-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('finds coding session by parentSessionId and repo', async () => {
    const parentSessionId = 'coord-' + Date.now();
    const repo = 'live-api';
    const codingSessionId = 'coding-abc12345';
    const shortId = codingSessionId.substring(7, 15);  // Extract short ID from coding-{shortId}
    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);

    fs.mkdirSync(worktreePath, { recursive: true });

    const metadata: CodingSessionMetadata = {
      type: 'coding',
      sessionId: codingSessionId,
      shortId,
      parentSessionId,
      provider: 'claude',
      providerSessionId: codingSessionId,
      repo,
      branch: 'agent0/test-branch',
      status: 'running',
      slackChannel: 'C-AGENT0-CODING',
      slackThreadTs: '1234567890.123456',
      originalChannel: 'C-ORIGINAL',
      originalThreadTs: '1234567890.000000',
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    const result = await findCodingSession(parentSessionId, repo);

    expect(result).toBeDefined();
    expect(result?.metadata.type).toBe('coding');
    expect((result?.metadata as CodingSessionMetadata).parentSessionId).toBe(parentSessionId);
    expect((result?.metadata as CodingSessionMetadata).repo).toBe(repo);
  });

  it('returns undefined for non-existent coding session', async () => {
    const result = await findCodingSession('non-existent', 'live-api');
    expect(result).toBeUndefined();
  });

  it('distinguishes between repos for same coordinator', async () => {
    const parentSessionId = 'coord-multi' + Date.now();
    const shortId1 = 'abc12345';
    const shortId2 = 'def67890';

    // Create coding session for live-api
    const liveApiPath = path.join(testSessionDir, `live-api-coding-${shortId1}`);
    fs.mkdirSync(liveApiPath, { recursive: true });
    fs.writeFileSync(
      path.join(liveApiPath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: `coding-${shortId1}`,
        shortId: shortId1,
        parentSessionId,
        provider: 'claude',
        providerSessionId: `coding-${shortId1}`,
        repo: 'live-api',
        branch: 'agent0/test-branch-1',
        status: 'running',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs: '1234567890.111111',
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1234567890.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Create coding session for live-web
    const liveWebPath = path.join(testSessionDir, `live-web-coding-${shortId2}`);
    fs.mkdirSync(liveWebPath, { recursive: true });
    fs.writeFileSync(
      path.join(liveWebPath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: `coding-${shortId2}`,
        shortId: shortId2,
        parentSessionId,
        provider: 'claude',
        providerSessionId: `coding-${shortId2}`,
        repo: 'live-web',
        branch: 'agent0/test-branch-2',
        status: 'running',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs: '1234567890.222222',
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1234567890.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Find live-api coding session
    const liveApiResult = await findCodingSession(parentSessionId, 'live-api');
    expect(liveApiResult).toBeDefined();
    expect((liveApiResult?.metadata as CodingSessionMetadata).repo).toBe('live-api');

    // Find live-web coding session
    const liveWebResult = await findCodingSession(parentSessionId, 'live-web');
    expect(liveWebResult).toBeDefined();
    expect((liveWebResult?.metadata as CodingSessionMetadata).repo).toBe('live-web');

    // Should not find back-office-go
    const backOfficeResult = await findCodingSession(parentSessionId, 'back-office-go');
    expect(backOfficeResult).toBeUndefined();
  });
});

/**
 * Tests for getSessionsDir() path computation
 * These tests validate the fix for the WORKTREE_BASE_PATH bug where
 * session-lookup was using the wrong path (/repos instead of /repos/sessions)
 */
describe('getSessionsDir', () => {
  let originalEnv: string | undefined;

  beforeEach(() => {
    originalEnv = process.env.WORKTREE_BASE_PATH;
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.WORKTREE_BASE_PATH = originalEnv;
    } else {
      delete process.env.WORKTREE_BASE_PATH;
    }
  });

  it('appends /sessions to WORKTREE_BASE_PATH', () => {
    process.env.WORKTREE_BASE_PATH = '/repos';
    expect(getSessionsDir()).toBe('/repos/sessions');
  });

  it('appends /sessions to custom base path', () => {
    process.env.WORKTREE_BASE_PATH = '/custom/path';
    expect(getSessionsDir()).toBe('/custom/path/sessions');
  });

  it('uses default /repos when env not set', () => {
    delete process.env.WORKTREE_BASE_PATH;
    expect(getSessionsDir()).toBe('/repos/sessions');
  });

  it('handles trailing slash in base path', () => {
    // path.join normalizes this
    process.env.WORKTREE_BASE_PATH = '/repos/';
    expect(getSessionsDir()).toBe('/repos/sessions');
  });
});

/**
 * Tests for worktree naming convention matching
 * These tests validate the new naming convention: {repo}-coding-{shortId}
 */
describe('worktree naming convention', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-naming-test-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('finds coding session with standard naming: {repo}-coding-{shortId}', async () => {
    // This is the new naming convention
    const parentSessionId = 'coord-abc12345';
    const codingSessionId = 'coding-abc12345';
    const shortId = 'abc12345';
    const repo = 'live-api';

    // Create worktree with new naming convention
    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId: codingSessionId,
        repo,
        status: 'running',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    const result = await findCodingSession(parentSessionId, repo);
    expect(result).toBeDefined();
    expect(result?.worktreePath).toBe(worktreePath);
  });

  it('does NOT match investigation worktrees (type != coding)', async () => {
    // Investigations have different directory pattern and metadata type
    const sessionId = 'test1234';
    const shortId = 'test1234';

    const worktreePath = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',  // NOT coding
        sessionId,
        shortId,
        botId: 'daemon',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Should NOT find this as a coding session
    const result = await findCodingSession(sessionId, 'live-api');
    expect(result).toBeUndefined();
  });

  it('matches parentSessionId with coord- prefix correctly', async () => {
    // parentSessionId format is 'coord-{shortId}'
    const parentSessionId = 'coord-fec29256';
    const codingSessionId = 'coding-abc12345';
    const shortId = 'abc12345';
    const repo = 'live-api';

    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId: codingSessionId,
        repo,
        status: 'pending',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    const result = await findCodingSession(parentSessionId, repo);
    expect(result).toBeDefined();
    expect((result?.metadata as CodingSessionMetadata).parentSessionId).toBe(parentSessionId);
  });
});

/**
 * Tests for providerSessionId persistence in CodingSessionMetadata
 * These tests validate the fix where providerSessionId (CLI session ID) is stored
 * so that --resume works correctly after daemon restart
 */
describe('providerSessionId persistence for CLI session resume', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-providerid-test-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('stores providerSessionId in coding session metadata', async () => {
    const parentSessionId = 'coord-agent1234';
    const codingSessionId = 'coding-abc12345';
    const shortId = 'abc12345';
    const repo = 'live-api';
    const providerSessionId = 'abc12345-6789-abcd-ef01-234567890abc';  // Claude session UUID

    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });

    // Create metadata WITH providerSessionId (as fixed code now does)
    const metadata: CodingSessionMetadata = {
      type: 'coding',
      sessionId: codingSessionId,
      shortId,
      parentSessionId,
      provider: 'claude',
      providerSessionId,  // Critical for --resume
      repo,
      branch: 'agent0/test-branch',
      status: 'running',
      slackChannel: 'C-AGENT0-CODING',
      slackThreadTs: '1234567890.123456',
      originalChannel: 'C-ORIGINAL',
      originalThreadTs: '1234567890.000000',
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    // Read back and verify providerSessionId is preserved
    const content = fs.readFileSync(path.join(worktreePath, '.agent0.json'), 'utf-8');
    const parsed = JSON.parse(content) as CodingSessionMetadata;

    expect(parsed.providerSessionId).toBe(providerSessionId);
  });

  it('recovers providerSessionId from metadata for session resume', async () => {
    const parentSessionId = 'coord-resume12';
    const codingSessionId = 'coding-resume12';
    const shortId = 'resume12';
    const repo = 'live-api';
    const originalProviderSessionId = 'orig1234-5678-90ab-cdef-1234567890ab';

    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });

    // Simulate worktree created with providerSessionId
    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId: originalProviderSessionId,
        repo,
        branch: 'agent0/test-branch',
        status: 'completed',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs: '1234567890.123456',
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1234567890.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Find the coding session (simulates daemon recovery)
    const result = await findCodingSession(parentSessionId, repo);

    expect(result).toBeDefined();
    expect((result?.metadata as CodingSessionMetadata).providerSessionId).toBe(originalProviderSessionId);
  });

  it('providerSessionId mismatch causes resume to fail (documents the bug)', () => {
    // This test documents the bug that was fixed:
    // If providerSessionId is not stored, recovery generates a DIFFERENT ID
    // which causes --resume to fail (empty response from Claude)

    const shortId = 'mismatch';

    // Old behavior (BUG): providerSessionId was not stored, so recovery would generate:
    const recoveredProviderSessionId = `agent-${shortId}`;  // e.g., "agent-mismatch"

    // But original Claude session used a random UUID:
    const originalProviderSessionId = 'deadbeef-1234-5678-90ab-cdef12345678';

    // These don't match - --resume would fail!
    expect(recoveredProviderSessionId).not.toBe(originalProviderSessionId);

    // With the fix, providerSessionId is stored in metadata and recovered correctly
    // so resumedProviderSessionId === originalProviderSessionId
  });

  it('preserves providerSessionId through metadata update', async () => {
    const parentSessionId = 'coord-preserve';
    const codingSessionId = 'coding-preserve';
    const shortId = 'preserve';
    const repo = 'live-api';
    const providerSessionId = 'preserve-1234-5678-90ab-cdef12345678';

    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });

    // Create with providerSessionId
    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId,
        repo,
        status: 'running',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Update metadata (e.g., add slackThreadTs)
    await updateSessionMetadata(worktreePath, { slackThreadTs: '1234.5678' });

    // Verify providerSessionId is preserved
    const content = fs.readFileSync(path.join(worktreePath, '.agent0.json'), 'utf-8');
    const parsed = JSON.parse(content);

    expect(parsed.providerSessionId).toBe(providerSessionId);
    expect(parsed.slackThreadTs).toBe('1234.5678');
  });
});

/**
 * Tests for slackThreadTs lookup after sessionUpdate
 * These tests validate the fix where slackThreadTs written via sessionUpdate
 * can be used for findSessionByThread lookups
 */
describe('slackThreadTs lookup integration', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-threadts-test-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('finds coding session by slackThreadTs after metadata update', async () => {
    const parentSessionId = 'coord-thread123';
    const codingSessionId = 'coding-thread12';
    const shortId = 'thread12';
    const repo = 'live-api';
    const slackThreadTs = '1234567890.123456';

    // Create coding session worktree
    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });

    // Initially create without slackThreadTs (simulates worktree creation)
    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId: codingSessionId,
        repo,
        status: 'running',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Simulate what Slack bot does: update metadata with slackThreadTs
    await updateSessionMetadata(worktreePath, { slackThreadTs });

    // Now findSessionByThread should find it
    const result = await findSessionByThread(slackThreadTs);
    expect(result).toBeDefined();
    expect(result?.worktreePath).toBe(worktreePath);
    expect((result?.metadata as CodingSessionMetadata).slackThreadTs).toBe(slackThreadTs);
  });

  it('returns undefined for slackThreadTs before metadata update', async () => {
    const parentSessionId = 'coord-nothrd12';
    const codingSessionId = 'coding-nothrd12';
    const shortId = 'nothrd12';
    const repo = 'live-api';
    const slackThreadTs = '9999999999.999999';

    // Create coding session worktree WITHOUT slackThreadTs
    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId: codingSessionId,
        repo,
        status: 'running',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        // NO slackThreadTs
      }, null, 2)
    );

    // Should NOT find by slackThreadTs since it's not set
    const result = await findSessionByThread(slackThreadTs);
    expect(result).toBeUndefined();
  });
});

/**
 * Test that investigation metadata includes slackThreadTs for followup lookups
 * This documents the bug where investigations weren't storing slackThreadTs in metadata,
 * causing followups to be treated as new investigations after daemon restart
 */
describe('investigation slackThreadTs persistence for followups', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-inv-threadts-test-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('finds investigation by slackThreadTs when stored in metadata', async () => {
    // Simulate daemon writing investigation metadata with threadTs (the fix)
    const sessionId = 'c08c6cc3-1234-5678-9abc-def012345678';
    const shortId = sessionId.substring(0, 8);
    const slackThreadTs = '1706384000.123456';
    const slackChannel = 'C12345ABC';

    const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataPath, { recursive: true });

    // This is how daemon SHOULD write metadata (with threadTs)
    const metadata: InvestigationMetadata = {
      type: 'investigation',
      sessionId,
      shortId,
      botId: 'bot1',
      slackThreadTs,  // Critical for followup lookup
      slackChannel,
      coordinators: [],
      activeCoordinatorId: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(metadataPath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    // Verify findSessionByThread can find it
    const result = await findSessionByThread(slackThreadTs);
    expect(result).toBeDefined();
    expect(result?.metadata.type).toBe('investigation');
    expect((result?.metadata as InvestigationMetadata).sessionId).toBe(sessionId);
    expect((result?.metadata as InvestigationMetadata).slackThreadTs).toBe(slackThreadTs);
  });

  it('fails to find investigation when slackThreadTs missing (documents the bug)', async () => {
    // This simulates the OLD buggy behavior where threadTs wasn't stored
    const sessionId = '9048eece-1234-5678-9abc-def012345678';
    const shortId = sessionId.substring(0, 8);
    const slackThreadTs = '1706385000.654321';

    const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataPath, { recursive: true });

    // OLD daemon behavior: didn't store threadTs
    const metadata = {
      type: 'investigation' as const,
      sessionId,
      shortId,
      botId: 'bot1',
      // slackThreadTs NOT included - this was the bug
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(metadataPath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    // Without threadTs in metadata, lookup by thread fails
    const result = await findSessionByThread(slackThreadTs);
    expect(result).toBeUndefined(); // This documents the bug - followups wouldn't work
  });

  it('supports followup workflow after daemon restart', async () => {
    // Simulate the complete followup scenario:
    // 1. Investigation created with threadTs in metadata
    // 2. Daemon restarts
    // 3. User sends followup in the same thread
    // 4. findSessionByThread should find the original investigation

    const sessionId = 'followup-test-uuid-1234567890ab';
    const shortId = sessionId.substring(0, 8);
    const slackThreadTs = '1706386000.111222';
    const slackChannel = 'C98765XYZ';

    // Investigations use investigation-{shortId} directory pattern for metadata
    const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataPath, { recursive: true });

    // Daemon writes metadata with threadTs (fixed behavior)
    const metadata: InvestigationMetadata = {
      type: 'investigation',
      sessionId,
      shortId,
      botId: 'bot1',
      slackThreadTs,
      slackChannel,
      coordinators: [],
      activeCoordinatorId: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(metadataPath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    // After daemon restart, Slack bot queries by threadTs
    // This simulates the handleSessionLookup NATS request
    const result = await findSessionByThread(slackThreadTs);

    expect(result).toBeDefined();
    expect(result?.metadata.type).toBe('investigation');

    // The result contains all info needed to resume the session
    const inv = result?.metadata as InvestigationMetadata;
    expect(inv.sessionId).toBe(sessionId);
    expect(inv.slackThreadTs).toBe(slackThreadTs);
    expect(inv.slackChannel).toBe(slackChannel);
  });

  it('finds investigation in investigation-{shortId} directory pattern', async () => {
    // Investigations now store metadata in dedicated directories: investigation-{shortId}
    // This is because investigations share /repos and can't have individual .agent0.json files there
    const sessionId = 'abcd1234-5678-90ab-cdef-1234567890ab';
    const shortId = sessionId.substring(0, 8);  // 'abcd1234'
    const slackThreadTs = '1706387000.333444';
    const slackChannel = 'CINVTEST';

    // Use the new investigation-{shortId} directory pattern
    const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataDir, { recursive: true });

    const metadata: InvestigationMetadata = {
      type: 'investigation',
      sessionId,
      shortId,
      botId: 'bot1',
      slackThreadTs,
      slackChannel,
      coordinators: [],
      activeCoordinatorId: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(metadataDir, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    // findSession should find it
    const resultById = await findSession(sessionId);
    expect(resultById).toBeDefined();
    expect(resultById?.metadata.type).toBe('investigation');
    expect((resultById?.metadata as InvestigationMetadata).sessionId).toBe(sessionId);

    // findSessionByThread should also find it
    const resultByThread = await findSessionByThread(slackThreadTs);
    expect(resultByThread).toBeDefined();
    expect((resultByThread?.metadata as InvestigationMetadata).slackThreadTs).toBe(slackThreadTs);
  });
});

/**
 * Tests for findCodingSessionByThread function
 * This supports the state migration where coding session threads are tracked
 * via daemon metadata instead of a centralized state file
 */
/**
 * CRITICAL: Tests for findSessionByThread priority
 *
 * These tests verify that when multiple session types match the same thread,
 * the correct session type is returned. With the unified session ID architecture,
 * investigation threads route to the active coordinator if one exists.
 *
 * Priority: investigation with activeCoordinatorId → active coordinator > investigation > coding
 */
describe('findSessionByThread priority', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-priority-test-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('routes to active coordinator when investigation has activeCoordinatorId', async () => {
    // With the new architecture:
    // - Investigation and coordinator share the same thread
    // - When activeCoordinatorId is set, follow-ups route to coordinator
    // - When no active coordinator, follow-ups route to investigation

    const parentThreadTs = '1706700000.parent';
    const investigationSessionId = 'b04e0d7c-1234-5678-9abc-def012345678';
    const coordinatorSessionId = 'coord-2d46c6c1';
    const invShortId = investigationSessionId.substring(0, 8);
    const coordShortId = coordinatorSessionId.substring(6, 14);

    // Create investigation metadata with activeCoordinatorId
    const invMetadataDir = path.join(testSessionDir, `investigation-${invShortId}`);
    fs.mkdirSync(invMetadataDir, { recursive: true });
    fs.writeFileSync(
      path.join(invMetadataDir, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId: investigationSessionId,
        shortId: invShortId,
        botId: 'bot1',
        slackThreadTs: parentThreadTs,  // Investigation's thread
        slackChannel: 'CPARENT',
        coordinators: [{ sessionId: coordinatorSessionId, status: 'active' }],
        activeCoordinatorId: coordinatorSessionId,  // Has active coordinator
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies InvestigationMetadata, null, 2)
    );

    // Create coordinator metadata (shares same thread as investigation)
    const coordMetadataDir = path.join(testSessionDir, `plans-${coordShortId}`);
    fs.mkdirSync(coordMetadataDir, { recursive: true });
    fs.writeFileSync(
      path.join(coordMetadataDir, '.agent0.json'),
      JSON.stringify({
        type: 'coordinator',
        sessionId: coordinatorSessionId,
        shortId: coordShortId,
        parentSessionId: investigationSessionId,
        childSessions: [],
        status: 'executing',
        botId: 'bot1',
        slackChannel: 'CPARENT',
        slackThreadTs: parentThreadTs,  // Same thread as investigation
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CoordinatorMetadata, null, 2)
    );

    // Lookup by parent thread - should return COORDINATOR (because activeCoordinatorId is set)
    const result = await findSessionByThread(parentThreadTs);

    expect(result).toBeDefined();
    expect(result?.metadata.type).toBe('coordinator');
    expect((result?.metadata as CoordinatorMetadata).sessionId).toBe(coordinatorSessionId);
  });

  it('returns coding session when only it matches (coding channel thread)', async () => {
    // Coding session threads are in #agent0-coding, different from parent thread
    // Only coding session matches, so it should be returned

    const codingThreadTs = '1706701000.coding';
    const parentSessionId = 'coord-abc12345';
    const codingSessionId = 'coding-abc12345';
    const shortId = 'abc12345';
    const repo = 'live-api';

    // Create coding session with coding channel thread
    const codingWorktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(codingWorktreePath, { recursive: true });
    fs.writeFileSync(
      path.join(codingWorktreePath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId: codingSessionId,
        repo,
        branch: 'agent0/test-branch',
        status: 'running',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs: codingThreadTs,  // Coding channel thread
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1706700000.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CodingSessionMetadata, null, 2)
    );

    // Lookup by coding thread - should return coding session
    const result = await findSessionByThread(codingThreadTs);

    expect(result).toBeDefined();
    expect(result?.metadata.type).toBe('coding');
    expect((result?.metadata as CodingSessionMetadata).slackThreadTs).toBe(codingThreadTs);
  });

  it('returns investigation when no active coordinator (multiple types same thread)', async () => {
    // When investigation has no active coordinator, return investigation
    // Even if coding sessions exist on same thread (unusual but tested)

    const sharedThreadTs = '1706702000.shared';
    const invSessionId = 'shared01-1234-5678-9abc-def012345678';
    const coordSessionId = 'coord-shared02';
    const codingSessionId = 'coding-shared03';
    const invShortId = invSessionId.substring(0, 8);
    const coordShortId = coordSessionId.substring(6, 14);
    const codingShortId = codingSessionId.substring(7, 15);

    // Create investigation WITHOUT active coordinator
    const invDir = path.join(testSessionDir, `investigation-${invShortId}`);
    fs.mkdirSync(invDir, { recursive: true });
    fs.writeFileSync(
      path.join(invDir, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId: invSessionId,
        shortId: invShortId,
        botId: 'bot1',
        slackThreadTs: sharedThreadTs,
        slackChannel: 'CSHARED',
        coordinators: [{ sessionId: coordSessionId, status: 'completed' }],  // Completed, not active
        activeCoordinatorId: null,  // No active coordinator
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies InvestigationMetadata, null, 2)
    );

    // Create completed coordinator
    const coordDir = path.join(testSessionDir, `plans-${coordShortId}`);
    fs.mkdirSync(coordDir, { recursive: true });
    fs.writeFileSync(
      path.join(coordDir, '.agent0.json'),
      JSON.stringify({
        type: 'coordinator',
        sessionId: coordSessionId,
        shortId: coordShortId,
        parentSessionId: invSessionId,
        childSessions: [codingSessionId],
        status: 'completed',
        botId: 'bot1',
        slackChannel: 'CSHARED',
        slackThreadTs: sharedThreadTs,  // Same thread
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CoordinatorMetadata, null, 2)
    );

    // Create coding session with same slackThreadTs (unusual but possible)
    const codingDir = path.join(testSessionDir, `live-api-coding-${codingShortId}`);
    fs.mkdirSync(codingDir, { recursive: true });
    fs.writeFileSync(
      path.join(codingDir, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId: codingShortId,
        parentSessionId: coordSessionId,
        provider: 'claude',
        providerSessionId: codingSessionId,
        repo: 'live-api',
        branch: 'agent0/test-branch',
        status: 'running',
        slackChannel: 'CSHARED',
        slackThreadTs: sharedThreadTs,  // Also matches (unusual)
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1706700000.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CodingSessionMetadata, null, 2)
    );

    // Should return investigation (no active coordinator)
    const result = await findSessionByThread(sharedThreadTs);

    expect(result).toBeDefined();
    expect(result?.metadata.type).toBe('investigation');
  });
});

/**
 * CRITICAL: Tests for findSession matching by metadata sessionId
 *
 * These tests verify that findSession matches by the sessionId in metadata,
 * NOT by directory name pattern matching. This was the source of a bug where
 * looking up coordinator sessionId "2d46c6c1-..." matched the child agent
 * directory "live-api-inv-2d46c6c1" instead of the coordinator.
 */
describe('findSession metadata matching', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-metadata-match-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('matches by metadata sessionId, not directory name', async () => {
    // Verify session lookup finds by metadata sessionId field, not directory pattern

    const coordinatorSessionId = 'coord-2d46c6c1';
    const coordinatorShortId = coordinatorSessionId.substring(6, 14);  // "2d46c6c1"
    const investigationSessionId = 'b04e0d7c';
    const codingSessionId = 'coding-2d46c6c1';

    // Create coding session directory that happens to have similar shortId
    const codingDir = path.join(testSessionDir, `live-api-coding-${coordinatorShortId}`);
    fs.mkdirSync(codingDir, { recursive: true });
    fs.writeFileSync(
      path.join(codingDir, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId: coordinatorShortId,
        parentSessionId: 'coord-different',  // Different parent
        provider: 'claude',
        providerSessionId: codingSessionId,
        repo: 'live-api',
        branch: 'agent0/test-branch',
        status: 'running',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs: '1706703000.000000',
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1706702000.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CodingSessionMetadata, null, 2)
    );

    // Create coordinator with the sessionId we'll be looking up
    const coordDir = path.join(testSessionDir, `plans-${coordinatorShortId}`);
    fs.mkdirSync(coordDir, { recursive: true });
    fs.writeFileSync(
      path.join(coordDir, '.agent0.json'),
      JSON.stringify({
        type: 'coordinator',
        sessionId: coordinatorSessionId,  // This is the sessionId we're looking for
        shortId: coordinatorShortId,
        parentSessionId: investigationSessionId,
        childSessions: [],
        status: 'executing',
        botId: 'bot1',
        slackChannel: 'CTEST',
        slackThreadTs: '1706703000.coord',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CoordinatorMetadata, null, 2)
    );

    // Look up by coordinator sessionId - should find coordinator, NOT coding session
    const result = await findSession(coordinatorSessionId);

    expect(result).toBeDefined();
    expect(result?.metadata.type).toBe('coordinator');
    expect((result?.metadata as CoordinatorMetadata).sessionId).toBe(coordinatorSessionId);
    // Should NOT return the coding session
    expect(result?.metadata.type).not.toBe('coding');
  });

  it('finds investigation by full sessionId even when coding session has matching shortId prefix', async () => {
    // Investigation sessionId "b04e0d7c-..." stored in "investigation-b04e0d7c"
    // Coding session with similar shortId in "live-api-coding-b04e0d7c"
    // findSession("b04e0d7c-...") should find investigation, not coding session

    const investigationSessionId = 'b04e0d7c-1234-5678-9abc-def012345678';
    const shortId = investigationSessionId.substring(0, 8);
    const codingSessionId = `coding-${shortId}`;

    // Create investigation metadata directory
    const invDir = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(invDir, { recursive: true });
    fs.writeFileSync(
      path.join(invDir, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId: investigationSessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs: '1706704000.inv',
        slackChannel: 'CINV',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies InvestigationMetadata, null, 2)
    );

    // Create coding session with similar shortId in directory name
    const codingDir = path.join(testSessionDir, `live-api-coding-${shortId}`);
    fs.mkdirSync(codingDir, { recursive: true });
    fs.writeFileSync(
      path.join(codingDir, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId: 'coord-xyz12345',
        provider: 'claude',
        providerSessionId: codingSessionId,
        repo: 'live-api',
        branch: 'agent0/test-branch',
        status: 'running',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs: '1706704000.000000',
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1706703000.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CodingSessionMetadata, null, 2)
    );

    // Look up by investigation sessionId
    const result = await findSession(investigationSessionId);

    expect(result).toBeDefined();
    expect(result?.metadata.type).toBe('investigation');
    expect((result?.metadata as InvestigationMetadata).sessionId).toBe(investigationSessionId);
  });

  it('finds correct session when multiple directories have similar shortIds', async () => {
    // Multiple sessions with similar-looking shortIds
    // Should only match exact sessionId in metadata

    const session1Id = 'abc12345-1111-1111-1111-111111111111';
    const session2Id = 'abc12346-2222-2222-2222-222222222222';  // Very similar prefix
    const short1 = session1Id.substring(0, 8);
    const short2 = session2Id.substring(0, 8);

    // Create two investigation directories
    const inv1Dir = path.join(testSessionDir, `investigation-${short1}`);
    fs.mkdirSync(inv1Dir, { recursive: true });
    fs.writeFileSync(
      path.join(inv1Dir, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId: session1Id,
        shortId: short1,
        botId: 'bot1',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies InvestigationMetadata, null, 2)
    );

    const inv2Dir = path.join(testSessionDir, `investigation-${short2}`);
    fs.mkdirSync(inv2Dir, { recursive: true });
    fs.writeFileSync(
      path.join(inv2Dir, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId: session2Id,
        shortId: short2,
        botId: 'bot1',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies InvestigationMetadata, null, 2)
    );

    // Look up session1 - should get session1, not session2
    const result1 = await findSession(session1Id);
    expect(result1).toBeDefined();
    expect((result1?.metadata as InvestigationMetadata).sessionId).toBe(session1Id);

    // Look up session2 - should get session2, not session1
    const result2 = await findSession(session2Id);
    expect(result2).toBeDefined();
    expect((result2?.metadata as InvestigationMetadata).sessionId).toBe(session2Id);
  });
});

describe('findCodingSessionByThread', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-codingthread-test-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('returns undefined for non-existent thread', async () => {
    const result = await findCodingSessionByThread('non-existent-thread');
    expect(result).toBeUndefined();
  });

  it('finds coding session by coding channel thread timestamp', async () => {
    const parentSessionId = 'coord-child1234';
    const codingSessionId = 'coding-child123';
    const shortId = 'child123';
    const repo = 'live-api';
    const slackThreadTs = '1706390000.123456';

    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });

    const metadata: CodingSessionMetadata = {
      type: 'coding',
      sessionId: codingSessionId,
      shortId,
      parentSessionId,
      provider: 'claude',
      providerSessionId: codingSessionId,
      repo,
      branch: 'agent0/test-branch',
      status: 'running',
      slackChannel: 'C-AGENT0-CODING',
      slackThreadTs,  // Coding channel thread
      originalChannel: 'C-ORIGINAL',
      originalThreadTs: '1706389000.000000',
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    const result = await findCodingSessionByThread(slackThreadTs);

    expect(result).toBeDefined();
    expect(result?.metadata.type).toBe('coding');
    expect((result?.metadata as CodingSessionMetadata).slackThreadTs).toBe(slackThreadTs);
    expect((result?.metadata as CodingSessionMetadata).parentSessionId).toBe(parentSessionId);
  });

  it('does NOT match investigations with same slackThreadTs', async () => {
    // findCodingSessionByThread should only match coding type
    const sessionId = 'notcoding1';
    const shortId = sessionId.substring(0, 8);
    const threadTs = '1706391000.654321';

    const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataPath, { recursive: true });

    // Investigation with slackThreadTs - should NOT be found
    const metadata: InvestigationMetadata = {
      type: 'investigation',
      sessionId,
      shortId,
      botId: 'bot1',
      slackThreadTs: threadTs,  // Same timestamp but different type
      coordinators: [],
      activeCoordinatorId: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(metadataPath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    // findCodingSessionByThread should return undefined (not an investigation)
    const result = await findCodingSessionByThread(threadTs);
    expect(result).toBeUndefined();
  });

  it('supports followup messages in coding channel threads', async () => {
    // This tests the workflow where user sends a followup in #agent0-coding
    // and the bot needs to find the corresponding coding session
    const parentSessionId = 'coord-followup1';
    const codingSessionId = 'coding-followup';
    const shortId = 'followup';
    const repo = 'live-web';
    const codingThreadTs = '1706392000.111222';
    const originalChannel = 'C12345';
    const originalThreadTs = '1706391000.000000';

    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });

    // Coding session with full context for posting link back
    const metadata: CodingSessionMetadata = {
      type: 'coding',
      sessionId: codingSessionId,
      shortId,
      parentSessionId,
      provider: 'claude',
      providerSessionId: codingSessionId,
      repo,
      branch: 'agent0/test-branch',
      status: 'running',
      slackChannel: 'C-AGENT0-CODING',
      slackThreadTs: codingThreadTs,
      originalChannel,
      originalThreadTs,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    const result = await findCodingSessionByThread(codingThreadTs);

    expect(result).toBeDefined();
    expect((result?.metadata as CodingSessionMetadata).slackThreadTs).toBe(codingThreadTs);
    expect((result?.metadata as CodingSessionMetadata).originalChannel).toBe(originalChannel);
    expect((result?.metadata as CodingSessionMetadata).originalThreadTs).toBe(originalThreadTs);
  });

  it('finds coding session after metadata update adds slackThreadTs', async () => {
    // Coding sessions may be created without slackThreadTs, then updated later
    const parentSessionId = 'coord-latethrd';
    const codingSessionId = 'coding-latethrd';
    const shortId = 'latethrd';
    const repo = 'live-api';
    const slackThreadTs = '1706393000.999888';

    const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(worktreePath, { recursive: true });

    // Create initially without slackThreadTs
    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify({
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId: codingSessionId,
        repo,
        status: 'running',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Should not find yet
    let result = await findCodingSessionByThread(slackThreadTs);
    expect(result).toBeUndefined();

    // Update with slackThreadTs (simulates Slack bot writing after thread created)
    await updateSessionMetadata(worktreePath, { slackThreadTs });

    // Now should find it
    result = await findCodingSessionByThread(slackThreadTs);
    expect(result).toBeDefined();
    expect((result?.metadata as CodingSessionMetadata).slackThreadTs).toBe(slackThreadTs);
  });
});
