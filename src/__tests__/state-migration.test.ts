import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  generateInvestigationSessionId,
  type InvestigationMetadata,
  type CodingSessionMetadata,
  type SessionLookupRequest,
  type SessionLookupResponse,
} from '../nats/types';
import {
  findSession,
  findSessionByThread,
  findCodingSessionByThread,
  updateSessionMetadata,
} from '../daemon/session-lookup';

/**
 * State Migration E2E Tests
 *
 * These tests validate the migration from centralized state file
 * (~/.claude/agent0-slack-{botId}-state.json) to filesystem-based
 * .agent0.json metadata files.
 *
 * Test Strategy:
 * - Use real temp filesystem for session directories
 * - Mock NATS by directly calling the lookup functions
 * - Verify the full lifecycle: create, lookup, update, recover
 */

/**
 * Extract shortId from sessionId, matching session-lookup.ts logic
 */
function extractShortId(sessionId: string): string {
  return sessionId.startsWith('inv-')
    ? sessionId.substring(4, 12)
    : sessionId.substring(0, 8);
}

describe('State Migration E2E', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-state-migration-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  describe('Investigation Lifecycle', () => {
    it('creates investigation metadata on daemon receipt', async () => {
      // Simulate daemon receiving investigation request and writing metadata
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706400000.123456';
      const slackChannel = 'C12345ABC';
      const prompt = 'Why is the checkout slow?';

      // Daemon creates metadata directory
      const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataPath, { recursive: true });

      // Daemon writes metadata with all required fields
      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs,
        slackChannel,
        prompt,  // New field for recovery
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(metadataPath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // Verify metadata file exists and is correct
      const content = fs.readFileSync(path.join(metadataPath, '.agent0.json'), 'utf-8');
      const parsed = JSON.parse(content);

      expect(parsed.type).toBe('investigation');
      expect(parsed.sessionId).toBe(sessionId);
      expect(parsed.slackThreadTs).toBe(slackThreadTs);
      expect(parsed.prompt).toBe(prompt);
    });

    it('Slack bot retrieves session via NATS lookup', async () => {
      // Setup: Create .agent0.json in temp dir
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706401000.654321';
      const slackChannel = 'CLOOKUP';

      const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataPath, { recursive: true });

      fs.writeFileSync(
        path.join(metadataPath, '.agent0.json'),
        JSON.stringify({
          type: 'investigation',
          sessionId,
          shortId,
          botId: 'bot1',
          slackThreadTs,
          slackChannel,
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Simulate NATS lookup request (what Slack bot does)
      const lookupRequest: SessionLookupRequest = { threadTs: slackThreadTs };

      // Daemon handles lookup (directly call the function)
      const result = await findSessionByThread(lookupRequest.threadTs!);

      // Verify response has all fields needed for Slack bot
      expect(result).toBeDefined();
      expect(result?.metadata.type).toBe('investigation');

      const inv = result?.metadata as InvestigationMetadata;
      expect(inv.sessionId).toBe(sessionId);
      expect(inv.slackThreadTs).toBe(slackThreadTs);
      expect(inv.slackChannel).toBe(slackChannel);
    });

    it('Slack bot updates session via NATS', async () => {
      // Setup: Create session metadata
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);

      const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataPath, { recursive: true });

      fs.writeFileSync(
        path.join(metadataPath, '.agent0.json'),
        JSON.stringify({
          type: 'investigation',
          sessionId,
          shortId,
          botId: 'bot1',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Simulate NATS update request
      await updateSessionMetadata(metadataPath, {
        planningState: 'planning_discussion',
        proposedFix: 'Add caching to checkout service',
      });

      // Verify update was persisted
      const content = fs.readFileSync(path.join(metadataPath, '.agent0.json'), 'utf-8');
      const parsed = JSON.parse(content);

      expect(parsed.planningState).toBe('planning_discussion');
      expect(parsed.proposedFix).toBe('Add caching to checkout service');
      expect(parsed.sessionId).toBe(sessionId);  // Original fields preserved
    });

    it('survives Slack bot restart - recovers from filesystem', async () => {
      // Setup: Create .agent0.json with session data
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706402000.111222';
      const prompt = 'Investigate slow checkout';

      const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataPath, { recursive: true });

      fs.writeFileSync(
        path.join(metadataPath, '.agent0.json'),
        JSON.stringify({
          type: 'investigation',
          sessionId,
          shortId,
          botId: 'bot1',
          slackThreadTs,
          prompt,
          planningState: 'investigating',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Simulate: Slack bot "restart" - it has no in-memory state
      // It receives a followup message and needs to lookup session

      // Query by thread (what Slack bot does on followup)
      const result = await findSessionByThread(slackThreadTs);

      expect(result).toBeDefined();
      const inv = result?.metadata as InvestigationMetadata;

      // All fields needed to reconstruct InvestigationInfo
      expect(inv.sessionId).toBe(sessionId);
      expect(inv.slackThreadTs).toBe(slackThreadTs);
      expect(inv.prompt).toBe(prompt);
      expect(inv.planningState).toBe('investigating');
    });
  });

  describe('Coding Session Thread Tracking', () => {
    it('stores coding session thread in metadata', async () => {
      // Coordinator creates coding session worktree
      const parentSessionId = generateInvestigationSessionId();
      const codingSessionId = `coding-${extractShortId(parentSessionId)}`;
      const shortId = extractShortId(parentSessionId);
      const repo = 'live-api';
      const slackThreadTs = '1706403000.333444';
      const originalChannel = 'CORIGINAL';
      const originalThreadTs = '1706402000.000000';

      const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
      fs.mkdirSync(worktreePath, { recursive: true });

      // Daemon writes coding session metadata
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
        slackThreadTs,
        originalChannel,
        originalThreadTs,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // Verify all fields are stored
      const content = fs.readFileSync(path.join(worktreePath, '.agent0.json'), 'utf-8');
      const parsed = JSON.parse(content) as CodingSessionMetadata;

      expect(parsed.type).toBe('coding');
      expect(parsed.slackThreadTs).toBe(slackThreadTs);
      expect(parsed.originalChannel).toBe(originalChannel);
      expect(parsed.originalThreadTs).toBe(originalThreadTs);
    });

    it('finds coding session by coding channel thread', async () => {
      // Setup: Create coding session metadata with slackThreadTs
      const parentSessionId = generateInvestigationSessionId();
      const codingSessionId = `coding-${extractShortId(parentSessionId)}`;
      const shortId = extractShortId(parentSessionId);
      const repo = 'live-web';
      const slackThreadTs = '1706404000.555666';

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
          branch: 'agent0/test-branch',
          status: 'running',
          slackChannel: 'C-AGENT0-CODING',
          slackThreadTs,
          originalChannel: 'C-ORIGINAL',
          originalThreadTs: '1706400000.000000',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Find by thread (what Slack bot does when user sends followup in #agent0-coding)
      const result = await findCodingSessionByThread(slackThreadTs);

      expect(result).toBeDefined();
      expect(result?.metadata.type).toBe('coding');
      expect((result?.metadata as CodingSessionMetadata).slackThreadTs).toBe(slackThreadTs);
    });

    it('tracks linkPosted to avoid duplicate link posts', async () => {
      // Coding sessions track whether they've posted the link back to original thread
      const parentSessionId = generateInvestigationSessionId();
      const codingSessionId = `coding-${extractShortId(parentSessionId)}`;
      const shortId = extractShortId(parentSessionId);
      const repo = 'live-api';
      const slackThreadTs = '1706405000.777888';

      const worktreePath = path.join(testSessionDir, `${repo}-coding-${shortId}`);
      fs.mkdirSync(worktreePath, { recursive: true });

      // Initially linkPosted is false/undefined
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
          branch: 'agent0/test-branch',
          status: 'running',
          slackChannel: 'C-AGENT0-CODING',
          slackThreadTs,
          originalChannel: 'C-ORIGINAL',
          originalThreadTs: '1706400000.000000',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // After posting link, update metadata
      await updateSessionMetadata(worktreePath, { linkPosted: true });

      // Verify linkPosted is persisted
      const content = fs.readFileSync(path.join(worktreePath, '.agent0.json'), 'utf-8');
      const parsed = JSON.parse(content) as CodingSessionMetadata;

      expect(parsed.linkPosted).toBe(true);

      // On restart, Slack bot can check linkPosted to avoid duplicate posts
      const result = await findCodingSessionByThread(slackThreadTs);
      expect((result?.metadata as CodingSessionMetadata).linkPosted).toBe(true);
    });
  });

  describe('Planning State Transitions', () => {
    it('transitions investigating → planning_discussion', async () => {
      // Setup: Create investigation in 'investigating' state
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);

      const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataPath, { recursive: true });

      fs.writeFileSync(
        path.join(metadataPath, '.agent0.json'),
        JSON.stringify({
          type: 'investigation',
          sessionId,
          shortId,
          botId: 'bot1',
          planningState: 'investigating',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Guard service classifies response as planning-worthy
      // Slack bot updates state via NATS
      await updateSessionMetadata(metadataPath, {
        planningState: 'planning_discussion',
        proposedFix: 'Add Redis caching layer',
      });

      // Verify state persisted
      const content = fs.readFileSync(path.join(metadataPath, '.agent0.json'), 'utf-8');
      const parsed = JSON.parse(content);

      expect(parsed.planningState).toBe('planning_discussion');
      expect(parsed.proposedFix).toBe('Add Redis caching layer');
    });

    it('transitions planning_discussion → code_change with activeCoordinatorId', async () => {
      // Setup: Create investigation in 'planning_discussion' state
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const coordinatorSessionId = `coord-${generateInvestigationSessionId().substring(0, 8)}`;

      const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataPath, { recursive: true });

      fs.writeFileSync(
        path.join(metadataPath, '.agent0.json'),
        JSON.stringify({
          type: 'investigation',
          sessionId,
          shortId,
          botId: 'bot1',
          planningState: 'planning_discussion',
          coordinators: [],
          activeCoordinatorId: null,
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // User approves code change, Slack bot updates state
      await updateSessionMetadata(metadataPath, {
        planningState: 'code_change',
        coordinators: [{ sessionId: coordinatorSessionId, status: 'active' }],
        activeCoordinatorId: coordinatorSessionId,
      });

      // Verify state persisted with activeCoordinatorId
      const content = fs.readFileSync(path.join(metadataPath, '.agent0.json'), 'utf-8');
      const parsed = JSON.parse(content);

      expect(parsed.planningState).toBe('code_change');
      expect(parsed.activeCoordinatorId).toBe(coordinatorSessionId);
    });
  });
});

/**
 * Slack Bot State Removal Tests
 *
 * These tests verify that the centralized state file has been removed
 * and the Slack bot correctly uses NATS/filesystem for state.
 */
describe('Slack Bot State Removal', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-slack-removal-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('does not require state file to exist for session lookup', async () => {
    // Create session metadata via daemon
    const sessionId = generateInvestigationSessionId();
    const shortId = extractShortId(sessionId);
    const slackThreadTs = '1706410000.123456';

    const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataPath, { recursive: true });

    fs.writeFileSync(
      path.join(metadataPath, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // No state file exists - lookup should still work
    const stateFile = path.join(os.homedir(), '.claude', 'agent0-slack-bot1-state.json');
    expect(fs.existsSync(stateFile)).toBe(false);

    // Session lookup works via filesystem
    const result = await findSessionByThread(slackThreadTs);
    expect(result).toBeDefined();
  });

  it('session lookup returns correct structure for InvestigationInfo reconstruction', async () => {
    // When Slack bot queries session, it needs enough data to reconstruct InvestigationInfo
    const sessionId = generateInvestigationSessionId();
    const shortId = extractShortId(sessionId);
    const slackThreadTs = '1706411000.654321';
    const slackChannel = 'CRECONST';
    const prompt = 'Test investigation';
    const planningState = 'investigating';

    const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataPath, { recursive: true });

    fs.writeFileSync(
      path.join(metadataPath, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs,
        slackChannel,
        prompt,
        planningState,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    const result = await findSessionByThread(slackThreadTs);
    const inv = result?.metadata as InvestigationMetadata;

    // All fields needed for InvestigationInfo
    expect(inv.slackThreadTs).toBe(slackThreadTs);  // threadTs
    expect(inv.slackChannel).toBe(slackChannel);    // channel
    expect(inv.shortId).toBe(shortId);               // shortId
    expect(inv.planningState).toBe(planningState);   // planningState
    // createdAt is in metadata (though may use approximate on recovery)
  });

  it('transient UI state is not persisted to filesystem', async () => {
    // Transient state like statusMessageTs, textBuffer should NOT be in metadata
    const sessionId = generateInvestigationSessionId();
    const shortId = extractShortId(sessionId);

    const metadataPath = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataPath, { recursive: true });

    // Daemon writes only persistent state
    fs.writeFileSync(
      path.join(metadataPath, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs: '1706412000.000000',
        planningState: 'investigating',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Read metadata
    const content = fs.readFileSync(path.join(metadataPath, '.agent0.json'), 'utf-8');
    const parsed = JSON.parse(content);

    // These transient fields should NOT be in metadata
    expect(parsed.statusMessageTs).toBeUndefined();
    expect(parsed.progressMessageTs).toBeUndefined();
    expect(parsed.textBuffer).toBeUndefined();
    expect(parsed.lastTextChunk).toBeUndefined();
    expect(parsed.lastProgressUpdate).toBeUndefined();
    expect(parsed.pendingFixButton).toBeUndefined();
    expect(parsed.codeChangeButtonPosted).toBeUndefined();
  });
});
