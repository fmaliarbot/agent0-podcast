/**
 * Session ID Architecture E2E Tests
 *
 * Real E2E tests that create metadata files inside the daemon container
 * and validate session lookup routing via the daemon's NATS handler.
 *
 * Tests the full multi-model session hierarchy:
 *   Investigation → Coordinator → Coding (Claude) + Coding (Codex)
 *
 * Requirements:
 * - NATS running on localhost:4222 (or NATS_URL env var)
 * - Daemon running in Docker with session lookup handler active
 *
 * Run with:
 *   npx vitest run src/__tests__/session-id-e2e.test.ts --reporter=verbose
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNATSClient, Topics, NATSClient } from '../nats/index.js';
import type {
  SessionLookupRequest,
  SessionLookupResponse,
} from '../nats/types.js';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const DOCKER_SERVICE = 'daemon';
const SESSIONS_PATH = '/repos/sessions';

// Test IDs - use unique 8-char short IDs to avoid collisions
const now = Date.now();

// Investigation (with active coordinator)
const INV_SHORT_ID = 'e2einv01';
const INV_SESSION_ID = INV_SHORT_ID;
const INV_THREAD_TS = `${now}.100`;

// Coordinator (active)
const COORD_SHORT_ID = 'e2ecrd01';
const COORD_SESSION_ID = `coord-${COORD_SHORT_ID}`;

// Coordinator (completed - first one)
const COORD_COMPLETED_SHORT = 'e2ecrd00';
const COORD_COMPLETED_ID = `coord-${COORD_COMPLETED_SHORT}`;

// Coding sessions (multi-model) - each needs unique short ID
const CODING_CLAUDE_SHORT = 'e2eclaud';
const CODING_CLAUDE_ID = `coding-${CODING_CLAUDE_SHORT}`;
const CODING_CLAUDE_THREAD = `${now}.201`;

const CODING_CODEX_SHORT = 'e2ecodex';
const CODING_CODEX_ID = `coding-${CODING_CODEX_SHORT}`;
const CODING_CODEX_THREAD = `${now}.202`;

// Investigation without coordinator (for fallthrough test)
const INV_NOCOORD_SHORT = 'e2einv02';
const INV_NOCOORD_ID = INV_NOCOORD_SHORT;
const INV_NOCOORD_THREAD = `${now}.300`;

/**
 * Create a directory and write .agent0.json inside the daemon container
 */
async function createSessionInDaemon(folderName: string, metadata: object): Promise<void> {
  const dir = `${SESSIONS_PATH}/${folderName}`;
  const json = JSON.stringify(metadata).replace(/"/g, '\\"');
  await execAsync(
    `docker-compose exec -T ${DOCKER_SERVICE} bash -c 'mkdir -p ${dir} && echo "${json}" > ${dir}/.agent0.json'`
  );
}

/**
 * Remove a test session directory from the daemon container
 */
async function removeSessionFromDaemon(folderName: string): Promise<void> {
  await execAsync(
    `docker-compose exec -T ${DOCKER_SERVICE} bash -c 'rm -rf ${SESSIONS_PATH}/${folderName}'`
  ).catch(() => {}); // Ignore errors
}

/**
 * List session directories in the daemon container (for debugging)
 */
async function listSessions(): Promise<string[]> {
  const { stdout } = await execAsync(
    `docker-compose exec -T ${DOCKER_SERVICE} ls ${SESSIONS_PATH}`
  );
  return stdout.trim().split('\n').filter(Boolean);
}

describe('Session ID Architecture E2E (Real Daemon)', () => {
  let nats: NATSClient | null = null;
  let daemonAvailable = false;

  // Track folders created for cleanup
  const createdFolders: string[] = [];

  beforeAll(async () => {
    // Connect to NATS
    try {
      nats = await createNATSClient({
        servers: NATS_URL,
        name: 'session-id-e2e',
      });
    } catch {
      console.warn('[E2E] NATS not available at', NATS_URL);
      return;
    }

    // Verify daemon is responding to session lookups
    try {
      const response = await nats.request<SessionLookupRequest, SessionLookupResponse>(
        Topics.sessionLookup(),
        { threadTs: 'e2e-probe-nonexistent' },
        { timeout: 3000 }
      );
      // If we get a response (even {found: false}), daemon handler is active
      daemonAvailable = response !== undefined;
      console.log('[E2E] Daemon session lookup handler:', daemonAvailable ? 'ACTIVE' : 'NOT RESPONDING');
    } catch (err: any) {
      console.warn('[E2E] Daemon not responding:', err.message);
      daemonAvailable = false;
    }

    if (!daemonAvailable) return;

    // Create the full session hierarchy in the daemon container
    const timestamp = new Date().toISOString();

    // 1. Investigation with active coordinator
    const invFolder = `investigation-${INV_SHORT_ID}`;
    await createSessionInDaemon(invFolder, {
      type: 'investigation',
      sessionId: INV_SESSION_ID,
      shortId: INV_SHORT_ID,
      botId: 'bot1',
      slackChannel: 'C-E2E-ENG',
      slackThreadTs: INV_THREAD_TS,
      coordinators: [
        { sessionId: COORD_COMPLETED_ID, status: 'completed' },
        { sessionId: COORD_SESSION_ID, status: 'active' },
      ],
      activeCoordinatorId: COORD_SESSION_ID,
      createdAt: timestamp,
      lastUsedAt: timestamp,
    });
    createdFolders.push(invFolder);

    // 2. Completed coordinator
    const coordCompletedFolder = `plans-${COORD_COMPLETED_SHORT}`;
    await createSessionInDaemon(coordCompletedFolder, {
      type: 'coordinator',
      sessionId: COORD_COMPLETED_ID,
      shortId: COORD_COMPLETED_SHORT,
      parentSessionId: INV_SESSION_ID,
      status: 'completed',
      botId: 'bot1',
      slackChannel: 'C-E2E-ENG',
      slackThreadTs: INV_THREAD_TS,
      childSessions: [],
      createdAt: timestamp,
      lastUsedAt: timestamp,
    });
    createdFolders.push(coordCompletedFolder);

    // 3. Active coordinator (same thread as investigation)
    const coordFolder = `plans-${COORD_SHORT_ID}`;
    await createSessionInDaemon(coordFolder, {
      type: 'coordinator',
      sessionId: COORD_SESSION_ID,
      shortId: COORD_SHORT_ID,
      parentSessionId: INV_SESSION_ID,
      status: 'executing',
      botId: 'bot1',
      slackChannel: 'C-E2E-ENG',
      slackThreadTs: INV_THREAD_TS,
      childSessions: [CODING_CLAUDE_ID, CODING_CODEX_ID],
      createdAt: timestamp,
      lastUsedAt: timestamp,
    });
    createdFolders.push(coordFolder);

    // 4. Coding session - Claude
    const claudeFolder = `live-api-coding-${CODING_CLAUDE_SHORT}`;
    await createSessionInDaemon(claudeFolder, {
      type: 'coding',
      sessionId: CODING_CLAUDE_ID,
      shortId: CODING_CLAUDE_SHORT,
      parentSessionId: COORD_SESSION_ID,
      provider: 'claude',
      providerSessionId: CODING_CLAUDE_ID,
      repo: 'live-api',
      branch: 'agent0/e2e-test-fix',
      status: 'running',
      botId: 'bot1',
      slackChannel: 'C-E2E-CODING',
      slackThreadTs: CODING_CLAUDE_THREAD,
      originalChannel: 'C-E2E-ENG',
      originalThreadTs: INV_THREAD_TS,
      prUrl: null,
      createdAt: timestamp,
      lastUsedAt: timestamp,
    });
    createdFolders.push(claudeFolder);

    // 5. Coding session - Codex
    const codexFolder = `live-api-coding-${CODING_CODEX_SHORT}`;
    await createSessionInDaemon(codexFolder, {
      type: 'coding',
      sessionId: CODING_CODEX_ID,
      shortId: CODING_CODEX_SHORT,
      parentSessionId: COORD_SESSION_ID,
      provider: 'codex',
      providerSessionId: `codex-generated-id`,
      repo: 'live-api',
      branch: 'agent0/e2e-test-fix-codex',
      status: 'running',
      botId: 'bot1',
      slackChannel: 'C-E2E-CODING',
      slackThreadTs: CODING_CODEX_THREAD,
      originalChannel: 'C-E2E-ENG',
      originalThreadTs: INV_THREAD_TS,
      prUrl: null,
      createdAt: timestamp,
      lastUsedAt: timestamp,
    });
    createdFolders.push(codexFolder);

    // 6. Investigation WITHOUT coordinator (for fallthrough test)
    const invNoCoordFolder = `investigation-${INV_NOCOORD_SHORT}`;
    await createSessionInDaemon(invNoCoordFolder, {
      type: 'investigation',
      sessionId: INV_NOCOORD_ID,
      shortId: INV_NOCOORD_SHORT,
      botId: 'bot1',
      slackChannel: 'C-E2E-ENG',
      slackThreadTs: INV_NOCOORD_THREAD,
      coordinators: [],
      activeCoordinatorId: null,
      createdAt: timestamp,
      lastUsedAt: timestamp,
    });
    createdFolders.push(invNoCoordFolder);

    console.log('[E2E] Created test sessions:', createdFolders);
  }, 30000);

  afterAll(async () => {
    // Clean up test sessions from daemon container
    for (const folder of createdFolders) {
      await removeSessionFromDaemon(folder);
    }
    console.log('[E2E] Cleaned up', createdFolders.length, 'test sessions');

    if (nats) {
      await nats.disconnect();
    }
  }, 15000);

  /**
   * Helper: perform a NATS session lookup and return the response
   */
  async function lookupByThread(threadTs: string): Promise<SessionLookupResponse> {
    if (!nats) throw new Error('NATS not connected');
    return nats.request<SessionLookupRequest, SessionLookupResponse>(
      Topics.sessionLookup(),
      { threadTs },
      { timeout: 5000 }
    );
  }

  async function lookupBySessionId(sessionId: string): Promise<SessionLookupResponse> {
    if (!nats) throw new Error('NATS not connected');
    return nats.request<SessionLookupRequest, SessionLookupResponse>(
      Topics.sessionLookup(),
      { sessionId },
      { timeout: 5000 }
    );
  }

  async function lookupByParentAndRepo(parentSessionId: string, repo: string): Promise<SessionLookupResponse> {
    if (!nats) throw new Error('NATS not connected');
    return nats.request<SessionLookupRequest, SessionLookupResponse>(
      Topics.sessionLookup(),
      { parentSessionId, repo },
      { timeout: 5000 }
    );
  }

  // =========================================================================
  // 1. Investigation follow-up routing
  // =========================================================================

  describe('Investigation follow-up', () => {
    it('lookup by threadTs (no active coordinator) returns investigation', async () => {
      if (!daemonAvailable) return;

      const response = await lookupByThread(INV_NOCOORD_THREAD);

      expect(response.found).toBe(true);
      expect(response.type).toBe('investigation');
      expect(response.sessionId).toBe(INV_NOCOORD_ID);
    });

    it('lookup by sessionId returns investigation', async () => {
      if (!daemonAvailable) return;

      const response = await lookupBySessionId(INV_NOCOORD_ID);

      expect(response.found).toBe(true);
      expect(response.type).toBe('investigation');
      expect(response.sessionId).toBe(INV_NOCOORD_ID);
    });
  });

  // =========================================================================
  // 2. Coordinator follow-up routing (active coordinator takes precedence)
  // =========================================================================

  describe('Coordinator follow-up routing', () => {
    it('lookup by investigation threadTs with active coordinator routes to coordinator', async () => {
      if (!daemonAvailable) return;

      // The investigation has activeCoordinatorId set
      // findSessionByThread should route to the active coordinator
      const response = await lookupByThread(INV_THREAD_TS);

      expect(response.found).toBe(true);
      expect(response.type).toBe('coordinator');
      expect(response.sessionId).toBe(COORD_SESSION_ID);
      expect(response.parentSessionId).toBe(INV_SESSION_ID);
    });

    it('active coordinator has same slackThreadTs as investigation', async () => {
      if (!daemonAvailable) return;

      const coordResponse = await lookupBySessionId(COORD_SESSION_ID);

      expect(coordResponse.found).toBe(true);
      expect(coordResponse.type).toBe('coordinator');
      expect(coordResponse.slackThreadTs).toBe(INV_THREAD_TS);
    });

    it('completed coordinator is NOT returned for thread lookup', async () => {
      if (!daemonAvailable) return;

      // Thread lookup should return the ACTIVE coordinator, not the completed one
      const response = await lookupByThread(INV_THREAD_TS);

      expect(response.found).toBe(true);
      expect(response.sessionId).not.toBe(COORD_COMPLETED_ID);
      expect(response.sessionId).toBe(COORD_SESSION_ID);
    });

    it('completed coordinator still findable by sessionId', async () => {
      if (!daemonAvailable) return;

      const response = await lookupBySessionId(COORD_COMPLETED_ID);

      expect(response.found).toBe(true);
      expect(response.type).toBe('coordinator');
      expect(response.sessionId).toBe(COORD_COMPLETED_ID);
    });
  });

  // =========================================================================
  // 3. Coding session follow-up routing (multi-model: Claude + Codex)
  // =========================================================================

  describe('Coding session follow-up (multi-model)', () => {
    it('Claude coding session found by its unique threadTs', async () => {
      if (!daemonAvailable) return;

      const response = await lookupByThread(CODING_CLAUDE_THREAD);

      expect(response.found).toBe(true);
      expect(response.type).toBe('coding');
      expect(response.sessionId).toBe(CODING_CLAUDE_ID);
      expect(response.parentSessionId).toBe(COORD_SESSION_ID);
    });

    it('Codex coding session found by its unique threadTs', async () => {
      if (!daemonAvailable) return;

      const response = await lookupByThread(CODING_CODEX_THREAD);

      expect(response.found).toBe(true);
      expect(response.type).toBe('coding');
      expect(response.sessionId).toBe(CODING_CODEX_ID);
      expect(response.parentSessionId).toBe(COORD_SESSION_ID);
    });

    it('Claude and Codex have DIFFERENT session IDs', async () => {
      if (!daemonAvailable) return;

      const claude = await lookupByThread(CODING_CLAUDE_THREAD);
      const codex = await lookupByThread(CODING_CODEX_THREAD);

      expect(claude.sessionId).not.toBe(codex.sessionId);
      expect(claude.sessionId).toBe(CODING_CLAUDE_ID);
      expect(codex.sessionId).toBe(CODING_CODEX_ID);
    });

    it('Claude and Codex have DIFFERENT threadTs (own threads in #agent0-coding)', async () => {
      if (!daemonAvailable) return;

      const claude = await lookupByThread(CODING_CLAUDE_THREAD);
      const codex = await lookupByThread(CODING_CODEX_THREAD);

      expect(claude.slackThreadTs).not.toBe(codex.slackThreadTs);
    });

    it('both coding sessions link to the SAME coordinator as parent', async () => {
      if (!daemonAvailable) return;

      const claude = await lookupByThread(CODING_CLAUDE_THREAD);
      const codex = await lookupByThread(CODING_CODEX_THREAD);

      expect(claude.parentSessionId).toBe(COORD_SESSION_ID);
      expect(codex.parentSessionId).toBe(COORD_SESSION_ID);
    });

    it('coding session includes originalChannel/originalThreadTs pointing to investigation', async () => {
      if (!daemonAvailable) return;

      const claude = await lookupByThread(CODING_CLAUDE_THREAD);

      expect(claude.originalChannel).toBe('C-E2E-ENG');
      expect(claude.originalThreadTs).toBe(INV_THREAD_TS);
    });

    it('NO cross-routing: Claude thread does NOT return Codex session', async () => {
      if (!daemonAvailable) return;

      const fromClaudeThread = await lookupByThread(CODING_CLAUDE_THREAD);
      const fromCodexThread = await lookupByThread(CODING_CODEX_THREAD);

      // Each thread returns its own session only
      expect(fromClaudeThread.sessionId).toBe(CODING_CLAUDE_ID);
      expect(fromCodexThread.sessionId).toBe(CODING_CODEX_ID);
    });
  });

  // =========================================================================
  // 4. Lookup by parentSessionId + repo (for coding session recovery)
  // =========================================================================

  describe('Lookup by parentSessionId + repo', () => {
    it('finds coding session by coordinator ID and repo', async () => {
      if (!daemonAvailable) return;

      const response = await lookupByParentAndRepo(COORD_SESSION_ID, 'live-api');

      expect(response.found).toBe(true);
      expect(response.type).toBe('coding');
      // Should find one of the coding sessions (first match by coordinator)
      expect([CODING_CLAUDE_ID, CODING_CODEX_ID]).toContain(response.sessionId);
      expect(response.parentSessionId).toBe(COORD_SESSION_ID);
    });
  });

  // =========================================================================
  // 5. Session hierarchy validation
  // =========================================================================

  describe('Full session hierarchy', () => {
    it('investigation → coordinator → coding chain is navigable', async () => {
      if (!daemonAvailable) return;

      // Start from investigation
      const inv = await lookupBySessionId(INV_SESSION_ID);
      expect(inv.found).toBe(true);
      expect(inv.type).toBe('investigation');

      // Follow to active coordinator (via thread lookup)
      const coord = await lookupByThread(INV_THREAD_TS);
      expect(coord.found).toBe(true);
      expect(coord.type).toBe('coordinator');
      expect(coord.parentSessionId).toBe(INV_SESSION_ID);

      // Follow to coding sessions
      const claude = await lookupByThread(CODING_CLAUDE_THREAD);
      expect(claude.found).toBe(true);
      expect(claude.type).toBe('coding');
      expect(claude.parentSessionId).toBe(COORD_SESSION_ID);

      const codex = await lookupByThread(CODING_CODEX_THREAD);
      expect(codex.found).toBe(true);
      expect(codex.type).toBe('coding');
      expect(codex.parentSessionId).toBe(COORD_SESSION_ID);
    });

    it('folder naming follows new patterns (no -inv-, no provider suffix)', async () => {
      if (!daemonAvailable) return;

      // Verify via session lookup that worktree paths match expected patterns
      const inv = await lookupBySessionId(INV_SESSION_ID);
      expect(inv.worktreePath).toContain(`investigation-${INV_SHORT_ID}`);

      const coord = await lookupBySessionId(COORD_SESSION_ID);
      expect(coord.worktreePath).toContain(`plans-${COORD_SHORT_ID}`);

      const claude = await lookupBySessionId(CODING_CLAUDE_ID);
      expect(claude.worktreePath).toContain(`live-api-coding-${CODING_CLAUDE_SHORT}`);
      // NO provider suffix
      expect(claude.worktreePath).not.toContain('-claude');

      const codex = await lookupBySessionId(CODING_CODEX_ID);
      expect(codex.worktreePath).toContain(`live-api-coding-${CODING_CODEX_SHORT}`);
      expect(codex.worktreePath).not.toContain('-codex');
    });
  });

  // =========================================================================
  // 6. Coding session follow-up routing
  // =========================================================================

  describe('Coding session follow-up routing', () => {
    it('follow-up on agent0.session.{codingSessionId}.followup reaches the daemon', async () => {
      if (!daemonAvailable) return;

      // The coding session metadata was already created in beforeAll
      // Verify the session exists first
      const session = await lookupBySessionId(CODING_CLAUDE_ID);
      expect(session.found).toBe(true);
      expect(session.type).toBe('coding');

      // Send follow-up via the unified session followup topic
      // The daemon will try to resume the CLI (which won't exist), but the key thing
      // is that routing works: the daemon receives the message and looks up the session.
      // If the daemon crashes or errors on routing, this test would timeout.
      await nats!.publish(Topics.sessionFollowup(CODING_CLAUDE_ID), {
        sessionId: CODING_CLAUDE_ID,
        text: 'test follow-up',
        userId: 'U-E2E-TEST',
        repo: 'live-api',
      });

      // Give daemon time to process
      await new Promise(resolve => setTimeout(resolve, 1000));

      // Verify the session is still accessible (daemon didn't crash)
      const sessionAfter = await lookupBySessionId(CODING_CLAUDE_ID);
      expect(sessionAfter.found).toBe(true);
    });

    it('multi-model: Claude and Codex follow-ups resolve to different sessions', async () => {
      if (!daemonAvailable) return;

      // Look up both coding sessions
      const claude = await lookupBySessionId(CODING_CLAUDE_ID);
      const codex = await lookupBySessionId(CODING_CODEX_ID);

      expect(claude.found).toBe(true);
      expect(codex.found).toBe(true);

      // They have the same parent but different session IDs
      expect(claude.parentSessionId).toBe(COORD_SESSION_ID);
      expect(codex.parentSessionId).toBe(COORD_SESSION_ID);
      expect(claude.sessionId).not.toBe(codex.sessionId);

      // Follow-up topics are different
      const claudeTopic = Topics.sessionFollowup(claude.sessionId!);
      const codexTopic = Topics.sessionFollowup(codex.sessionId!);
      expect(claudeTopic).not.toBe(codexTopic);
      expect(claudeTopic).toBe(`agent0.session.${CODING_CLAUDE_ID}.followup`);
      expect(codexTopic).toBe(`agent0.session.${CODING_CODEX_ID}.followup`);
    });

    it('follow-up routing uses coding sessionId from lookup, not coordinator ID', async () => {
      if (!daemonAvailable) return;

      // Look up by the coding thread's threadTs
      const session = await lookupByThread(CODING_CLAUDE_THREAD);
      expect(session.found).toBe(true);
      expect(session.type).toBe('coding');

      // The sessionId returned is the coding session's own ID
      expect(session.sessionId).toBe(CODING_CLAUDE_ID);
      // NOT the coordinator ID
      expect(session.sessionId).not.toBe(COORD_SESSION_ID);

      // The follow-up topic should use the coding session ID
      const followupTopic = Topics.sessionFollowup(session.sessionId!);
      expect(followupTopic).toContain('coding-');
      expect(followupTopic).not.toContain('coord-');
    });
  });

  // =========================================================================
  // 7. Nonexistent session
  // =========================================================================

  describe('Edge cases', () => {
    it('lookup for nonexistent threadTs returns found=false', async () => {
      if (!daemonAvailable) return;

      const response = await lookupByThread('9999999999.999');

      expect(response.found).toBe(false);
    });

    it('lookup for nonexistent sessionId returns found=false', async () => {
      if (!daemonAvailable) return;

      const response = await lookupBySessionId('nonexistent-id-12345678');

      expect(response.found).toBe(false);
    });
  });
});
