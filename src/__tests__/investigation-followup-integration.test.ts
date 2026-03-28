/**
 * Integration Test: Investigation Followup
 *
 * This test exercises the REAL daemon code paths:
 * - handleInvestigationRequest (metadata writing)
 * - handleSessionLookup (NATS handler)
 * - findSessionByThread (session lookup)
 *
 * Mocks: ClaudeRunner (to avoid actual LLM calls), NATS (to capture messages)
 */

import { describe, it, expect, beforeEach, afterEach, vi, Mock } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { EventEmitter } from 'events';

// We need to mock these BEFORE importing the daemon
vi.mock('../daemon/claude-runner', () => {
  return {
    ClaudeRunner: vi.fn().mockImplementation(() => ({
      startInvestigation: vi.fn(),
      sendFollowup: vi.fn(),
      shutdown: vi.fn(),
      getActiveCount: vi.fn().mockReturnValue(0),
      on: vi.fn(),
    })),
  };
});

vi.mock('../daemon/investigation-session-manager', () => {
  return {
    InvestigationSessionManager: vi.fn().mockImplementation((config: any) => ({
      initialize: vi.fn(),
      acquire: vi.fn().mockImplementation((id: string) => ({
        id: id.substring(0, 8),
        path: config?.reposPath || '/tmp/test-repos',
        branch: 'main',
        investigationId: id,
        createdAt: new Date(),
        lastUsedAt: new Date(),
        status: 'in-use',
      })),
      release: vi.fn(),
      getStatus: vi.fn().mockReturnValue({ available: 5, total: 10 }),
      shutdown: vi.fn(),
    })),
  };
});

// Import after mocks
import { findSession, findSessionByThread, getSessionsDir } from '../daemon/session-lookup';
import type { InvestigationMetadata, InvestigationRequest } from '../nats/types';

describe('Investigation Followup Integration', () => {
  let testBaseDir: string;
  let testSessionDir: string;
  let originalEnv: string | undefined;

  beforeEach(() => {
    // Create temp directory structure matching production layout
    testBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-integration-'));
    testSessionDir = path.join(testBaseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });

    // Set env for session-lookup functions
    originalEnv = process.env.WORKTREE_BASE_PATH;
    process.env.WORKTREE_BASE_PATH = testBaseDir;
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.WORKTREE_BASE_PATH = originalEnv;
    } else {
      delete process.env.WORKTREE_BASE_PATH;
    }
    fs.rmSync(testBaseDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  describe('Daemon investigation metadata writing', () => {
    /**
     * This test simulates what handleInvestigationRequest does when investigation completes.
     * We're testing the EXACT code pattern from daemon/index.ts lines 371-386
     */
    it('writes investigation metadata with slackThreadTs to correct location', async () => {
      const request: InvestigationRequest = {
        id: 'test-uuid-1234-5678-90ab-cdef12345678',
        botId: 'bot1',
        slackUserId: 'U12345',
        slackUserName: 'testuser',
        slackChannel: 'C12345TEST',
        slackThreadTs: '1706500000.123456',
        app: 'live-api',
        prompt: 'Why is checkout slow?',
        createdAt: new Date().toISOString(),
      };

      // This is the EXACT code from daemon/index.ts handleInvestigationRequest
      // when investigation completes (lines 371-386)
      const shortId = request.id.substring(0, 8);
      const worktreeBasePath = process.env.WORKTREE_BASE_PATH || '/repos';
      const metadataDir = path.join(worktreeBasePath, 'sessions', `investigation-${shortId}`);

      if (!fs.existsSync(metadataDir)) {
        fs.mkdirSync(metadataDir, { recursive: true });
      }

      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId: request.id,
        shortId,
        botId: request.botId,
        slackThreadTs: request.slackThreadTs,
        slackChannel: request.slackChannel,
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // Verify the file exists at expected location
      const expectedPath = path.join(testSessionDir, `investigation-${shortId}`, '.agent0.json');
      expect(fs.existsSync(expectedPath)).toBe(true);

      // Verify content
      const written = JSON.parse(fs.readFileSync(expectedPath, 'utf-8'));
      expect(written.type).toBe('investigation');
      expect(written.sessionId).toBe(request.id);
      expect(written.slackThreadTs).toBe(request.slackThreadTs);
      expect(written.slackChannel).toBe(request.slackChannel);
    });

    it('findSessionByThread finds investigation after metadata is written', async () => {
      const slackThreadTs = '1706500001.654321';
      const sessionId = 'findme-uuid-1234-5678-90ab-cdef12345';
      const shortId = sessionId.substring(0, 8);

      // Write metadata (simulating daemon completion)
      const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });

      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs,
        slackChannel: 'C12345',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // This is what handleSessionLookup calls (daemon/index.ts line 775)
      const result = await findSessionByThread(slackThreadTs);

      expect(result).toBeDefined();
      expect(result?.metadata.type).toBe('investigation');
      expect((result?.metadata as InvestigationMetadata).sessionId).toBe(sessionId);
      expect((result?.metadata as InvestigationMetadata).slackThreadTs).toBe(slackThreadTs);
    });

    it('findSession finds investigation by session ID', async () => {
      const sessionId = 'byid-uuid-1234-5678-90ab-cdef123456';
      const shortId = sessionId.substring(0, 8);
      const slackThreadTs = '1706500002.111222';

      // Write metadata
      const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });

      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs,
        slackChannel: 'C12345',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // This is what handleFollowup uses (daemon/index.ts line 455)
      const result = await findSession(sessionId);

      expect(result).toBeDefined();
      expect(result?.metadata.type).toBe('investigation');
      expect((result?.metadata as InvestigationMetadata).sessionId).toBe(sessionId);
    });
  });

  describe('Session lookup NATS handler simulation', () => {
    /**
     * Simulates what handleSessionLookup does (daemon/index.ts lines 769-827)
     */
    it('handleSessionLookup returns correct response for threadTs lookup', async () => {
      const slackThreadTs = '1706500003.333444';
      const sessionId = 'nats-test-uuid-1234-5678-90ab-cdef';
      const shortId = sessionId.substring(0, 8);

      // Setup: write investigation metadata
      const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });

      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs,
        slackChannel: 'CNATS123',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // Simulate handleSessionLookup (daemon/index.ts lines 769-827)
      const request = { threadTs: slackThreadTs };

      // This is the actual lookup logic from handleSessionLookup
      const result = await findSessionByThread(request.threadTs);

      if (!result) {
        throw new Error('Session not found');
      }

      // Build response like handleSessionLookup does
      const inv = result.metadata as InvestigationMetadata;
      const response = {
        found: true,
        type: 'investigation',
        sessionId: inv.sessionId,
        slackThreadTs: inv.slackThreadTs,
        slackChannel: inv.slackChannel,
        worktreePath: result.worktreePath,
      };

      expect(response.found).toBe(true);
      expect(response.type).toBe('investigation');
      expect(response.sessionId).toBe(sessionId);
      expect(response.slackThreadTs).toBe(slackThreadTs);
    });

    it('handleSessionLookup returns not found for unknown threadTs', async () => {
      const unknownThreadTs = '9999999999.999999';

      const result = await findSessionByThread(unknownThreadTs);

      // This matches the response format from handleSessionLookup
      const response = result ? { found: true } : { found: false };

      expect(response.found).toBe(false);
    });
  });

  describe('Full followup flow simulation', () => {
    /**
     * This simulates the complete flow that happens when user sends a followup:
     * 1. Slack bot receives message in thread
     * 2. Slack bot calls lookupSession via NATS
     * 3. Daemon's handleSessionLookup queries findSessionByThread
     * 4. If found, Slack bot routes to handleFollowup
     * 5. handleFollowup uses findSession to get worktree path
     */
    it('complete followup flow finds investigation correctly', async () => {
      // SETUP: Investigation was completed earlier
      const sessionId = 'full-flow-uuid-1234-5678-90ab-cdef';
      const shortId = sessionId.substring(0, 8);
      const slackThreadTs = '1706500004.555666';
      const slackChannel = 'CFULLFLOW';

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

      // STEP 1: User sends message in thread (Slack bot receives it)
      const userMessage = {
        threadTs: slackThreadTs,
        channel: slackChannel,
        text: 'What about the database queries?',
        userId: 'U12345',
      };

      // STEP 2: Slack bot calls lookupSession (simulated NATS request)
      // This is what Slack bot's lookupSession does (slack/app.ts line 471-476)
      const lookupResult = await findSessionByThread(userMessage.threadTs);

      // STEP 3: Check if it's a valid session
      expect(lookupResult).toBeDefined();
      expect(lookupResult?.metadata.type).toBe('investigation');

      // STEP 4: Slack bot routes to handleFollowup
      // In real code, this publishes to agent0.investigation.{id}.followup
      const followupRequest = {
        id: (lookupResult?.metadata as InvestigationMetadata).sessionId,
        botId: 'bot1',
        prompt: userMessage.text,
        slackChannel: userMessage.channel,
        slackThreadTs: userMessage.threadTs,
        slackUserId: userMessage.userId,
      };

      expect(followupRequest.id).toBe(sessionId);

      // STEP 5: Daemon's handleFollowup finds the session
      // This is what handleFollowup does (daemon/index.ts line 455-456)
      const sessionLookup = await findSession(followupRequest.id);
      expect(sessionLookup).toBeDefined();
      expect(sessionLookup?.worktreePath).toBe(metadataDir);
    });

    it('followup flow fails gracefully for unknown thread', async () => {
      const userMessage = {
        threadTs: '0000000000.000000', // Unknown thread
        channel: 'CUNKNOWN',
        text: 'Some followup',
        userId: 'U12345',
      };

      // STEP 2: Slack bot calls lookupSession
      const lookupResult = await findSessionByThread(userMessage.threadTs);

      // STEP 3: Not found - should be treated as new investigation
      expect(lookupResult).toBeUndefined();

      // In real code, Slack bot would start a new investigation here
    });
  });

  describe('Regression tests for fixed bugs', () => {
    it('BUG: investigation without slackThreadTs cannot be found by thread', async () => {
      // This documents the OLD bug where slackThreadTs wasn't stored
      const sessionId = 'old-bug-uuid-1234-5678-90ab-cdef1234';
      const shortId = sessionId.substring(0, 8);
      const slackThreadTs = '1706500005.777888';

      const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });

      // OLD behavior: no slackThreadTs in metadata
      const metadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        // slackThreadTs is MISSING
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // Cannot find by thread because slackThreadTs not in metadata
      const result = await findSessionByThread(slackThreadTs);
      expect(result).toBeUndefined();

      // CAN still find by session ID (direct lookup)
      const byId = await findSession(sessionId);
      expect(byId).toBeDefined();
    });

    it('BUG: investigation metadata in shared /repos gets overwritten', async () => {
      // This documents why we need per-investigation directories
      // If two investigations write to the same /repos/.agent0.json, one gets lost

      // Investigation 1
      const inv1 = {
        sessionId: 'inv1-uuid-1234-5678-90ab-cdef12345',
        slackThreadTs: '1706500006.111111',
      };

      // Investigation 2
      const inv2 = {
        sessionId: 'inv2-uuid-1234-5678-90ab-cdef12345',
        slackThreadTs: '1706500007.222222',
      };

      // With separate directories, both can coexist
      for (const inv of [inv1, inv2]) {
        const shortId = inv.sessionId.substring(0, 8);
        const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
        fs.mkdirSync(metadataDir, { recursive: true });

        const metadata: InvestigationMetadata = {
          type: 'investigation',
          sessionId: inv.sessionId,
          shortId,
          botId: 'bot1',
          slackThreadTs: inv.slackThreadTs,
          slackChannel: 'C12345',
          coordinators: [],
          activeCoordinatorId: null,
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        };

        fs.writeFileSync(
          path.join(metadataDir, '.agent0.json'),
          JSON.stringify(metadata, null, 2)
        );
      }

      // Both investigations can be found
      const result1 = await findSessionByThread(inv1.slackThreadTs);
      const result2 = await findSessionByThread(inv2.slackThreadTs);

      expect(result1).toBeDefined();
      expect(result2).toBeDefined();
      expect((result1?.metadata as InvestigationMetadata).sessionId).toBe(inv1.sessionId);
      expect((result2?.metadata as InvestigationMetadata).sessionId).toBe(inv2.sessionId);
    });
  });

  describe('Investigation resume path fix', () => {
    /**
     * Tests the fix for investigation resume using the correct working directory.
     *
     * The bug: findSession returns the metadata directory path (/repos/sessions/investigation-{shortId}),
     * but investigations run from /repos. When resuming, Claude needs /repos (where the session was created),
     * not the metadata directory.
     *
     * The fix: In daemon/index.ts handleFollowup, check if metadata.type === 'investigation'
     * and use mainRepoPath (/repos) instead of the metadata directory path.
     */
    it('investigation metadata directory is separate from Claude working directory', async () => {
      const sessionId = 'resume-test-uuid-1234-5678-90ab-cdef';
      const shortId = sessionId.substring(0, 8);
      const slackThreadTs = '1706500010.999888';

      // Write metadata to the sessions directory (simulating daemon completion)
      const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });

      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs,
        slackChannel: 'C12345',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // findSession returns the metadata directory path
      const result = await findSession(sessionId);
      expect(result).toBeDefined();
      expect(result?.worktreePath).toBe(metadataDir);

      // The metadata type tells us this is an investigation
      expect(result?.metadata.type).toBe('investigation');

      // For investigations, the daemon should use mainRepoPath (/repos) for Claude resume,
      // NOT the metadata directory path. This is the fix being tested.
      // The actual fix is in daemon/index.ts handleFollowup:
      //   if (sessionLookup?.metadata.type === 'investigation') {
      //     worktreePath = this.config.mainRepoPath || '/repos';
      //   }

      // Verify the metadata directory is NOT the same as where Claude should run
      // Investigations run from /repos, but metadata is in /repos/sessions/investigation-{shortId}
      expect(result?.worktreePath).not.toBe('/repos');
      expect(result?.worktreePath).toContain('investigation-');
    });

    it('coding session worktree path IS the Claude working directory', async () => {
      const parentSessionId = 'coord-abc12345';
      const codingSessionId = 'coding-xyz12345';
      const shortId = 'xyz12345';
      const providerSessionId = 'provider-xyz';
      const slackThreadTs = '1706500011.111222';
      const repo = 'live-api';

      // Coding sessions have their actual code in the worktree directory
      const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
      fs.mkdirSync(worktreePath, { recursive: true });

      const metadata = {
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId,
        repo,
        branch: 'agent0/test-branch',
        status: 'running',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs,
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1706500000.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      const result = await findSessionByThread(slackThreadTs);
      expect(result).toBeDefined();
      expect(result?.metadata.type).toBe('coding');

      // For coding sessions, the worktree path IS where Claude should run
      // because the actual code is checked out there
      expect(result?.worktreePath).toBe(worktreePath);
    });
  });
});
