import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  handleSessionLookup,
  handleSessionUpdate,
} from '../daemon/session-handlers';
import {
  generateInvestigationSessionId,
  type InvestigationMetadata,
  type CodingSessionMetadata,
  type CoordinatorMetadata,
} from '../nats/types';

/**
 * Tests for the REAL session handler functions.
 *
 * These test the actual code that runs in the daemon when it receives
 * NATS requests from the Slack bot. The handlers are extracted into
 * session-handlers.ts to make them directly testable.
 */

function extractShortId(sessionId: string): string {
  if (sessionId.startsWith('coord-')) {
    return sessionId.substring(6, 14);
  }
  if (sessionId.startsWith('coding-')) {
    return sessionId.substring(7, 15);
  }
  return sessionId.startsWith('inv-')
    ? sessionId.substring(4, 12)
    : sessionId.substring(0, 8);
}

describe('handleSessionLookup (real handler)', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-handlers-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  describe('investigation lookup', () => {
    it('finds investigation by threadTs', async () => {
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706600000.123456';
      const slackChannel = 'CTEST123';

      // Create investigation metadata
      const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });
      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify({
          type: 'investigation',
          sessionId,
          shortId,
          botId: 'bot1',
          slackThreadTs,
          slackChannel,
          planningState: 'investigating',
          coordinators: [],
          activeCoordinatorId: null,
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        } satisfies InvestigationMetadata, null, 2)
      );

      // Call the REAL handler
      const response = await handleSessionLookup({ threadTs: slackThreadTs });

      expect(response.found).toBe(true);
      expect(response.type).toBe('investigation');
      expect(response.sessionId).toBe(sessionId);
      expect(response.slackThreadTs).toBe(slackThreadTs);
      expect(response.slackChannel).toBe(slackChannel);
      expect(response.planningState).toBe('investigating');
    });

    it('finds investigation by sessionId', async () => {
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706601000.654321';

      const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });
      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify({
          type: 'investigation',
          sessionId,
          shortId,
          botId: 'bot1',
          slackThreadTs,
          slackChannel: 'CBYID',
          coordinators: [],
          activeCoordinatorId: null,
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        } satisfies InvestigationMetadata, null, 2)
      );

      const response = await handleSessionLookup({ sessionId });

      expect(response.found).toBe(true);
      expect(response.sessionId).toBe(sessionId);
    });

    it('returns found=false for non-existent session', async () => {
      const response = await handleSessionLookup({ threadTs: 'nonexistent.thread' });

      expect(response.found).toBe(false);
    });
  });

  describe('coordinator lookup', () => {
    it('finds coordinator by sessionId', async () => {
      const sessionId = 'coord-' + generateInvestigationSessionId().substring(0, 8);
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706602000.coord';
      const slackChannel = 'CCOORD';

      // Coordinators use plans-{shortId} directory pattern
      const metadataDir = path.join(testSessionDir, `plans-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });
      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify({
          type: 'coordinator',
          sessionId,
          shortId,
          parentSessionId: 'parent-inv-123',
          childSessions: [],
          status: 'planning',
          botId: 'bot1',
          slackThreadTs,
          slackChannel,
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        } satisfies CoordinatorMetadata, null, 2)
      );

      const response = await handleSessionLookup({ sessionId });

      expect(response.found).toBe(true);
      expect(response.type).toBe('coordinator');
      expect(response.sessionId).toBe(sessionId);
      expect(response.slackThreadTs).toBe(slackThreadTs);
    });
  });

  describe('coding session lookup', () => {
    it('finds coding session by parentSessionId and repo', async () => {
      const parentSessionId = 'coord-' + generateInvestigationSessionId().substring(0, 8);
      const codingSessionId = 'coding-' + generateInvestigationSessionId().substring(0, 8);
      const shortId = extractShortId(codingSessionId);
      const repo = 'live-api';
      const slackThreadTs = '1706603000.coding';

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
          originalThreadTs: '1706602000.original',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        } satisfies CodingSessionMetadata, null, 2)
      );

      const response = await handleSessionLookup({ parentSessionId, repo });

      expect(response.found).toBe(true);
      expect(response.type).toBe('coding');
      expect(response.parentSessionId).toBe(parentSessionId);
      expect(response.repo).toBe(repo);
      expect(response.slackThreadTs).toBe(slackThreadTs);
    });
  });
});

describe('handleSessionUpdate (real handler)', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-update-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('updates investigation planningState', async () => {
    const sessionId = generateInvestigationSessionId();
    const shortId = extractShortId(sessionId);

    const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataDir, { recursive: true });
    fs.writeFileSync(
      path.join(metadataDir, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        planningState: 'investigating',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Call the REAL handler
    const response = await handleSessionUpdate({
      sessionId,
      updates: {
        planningState: 'planning_discussion',
        proposedFix: 'Add caching layer',
      },
    });

    expect(response.success).toBe(true);

    // Verify the file was actually updated
    const content = fs.readFileSync(path.join(metadataDir, '.agent0.json'), 'utf-8');
    const updated = JSON.parse(content);
    expect(updated.planningState).toBe('planning_discussion');
    expect(updated.proposedFix).toBe('Add caching layer');
  });

  it('updates coding session by parentSessionId and repo', async () => {
    const parentSessionId = 'coord-' + generateInvestigationSessionId().substring(0, 8);
    const codingSessionId = 'coding-' + generateInvestigationSessionId().substring(0, 8);
    const shortId = extractShortId(codingSessionId);
    const repo = 'live-web';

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
        slackThreadTs: '1234567890.123456',
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1234567890.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    const response = await handleSessionUpdate({
      parentSessionId,
      repo,
      updates: {
        status: 'completed',
        slackThreadTs: '1706605000.updated',
      },
    });

    expect(response.success).toBe(true);

    const content = fs.readFileSync(path.join(worktreePath, '.agent0.json'), 'utf-8');
    const updated = JSON.parse(content);
    expect(updated.status).toBe('completed');
    expect(updated.slackThreadTs).toBe('1706605000.updated');
  });

  it('returns error for non-existent session', async () => {
    const response = await handleSessionUpdate({
      sessionId: 'inv-nonexistent',
      updates: { planningState: 'investigating' },
    });

    expect(response.success).toBe(false);
    expect(response.error).toContain('not found');
  });
});

describe('restart recovery scenario (real handlers)', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-restart-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('full flow: create → restart → lookup → continue', async () => {
    // === PHASE 1: Daemon creates investigation ===
    const sessionId = generateInvestigationSessionId();
    const shortId = extractShortId(sessionId);
    const slackThreadTs = '1706610000.restart';
    const slackChannel = 'CRESTART';

    const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
    fs.mkdirSync(metadataDir, { recursive: true });
    fs.writeFileSync(
      path.join(metadataDir, '.agent0.json'),
      JSON.stringify({
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs,
        slackChannel,
        planningState: 'investigating',
        prompt: 'Why is checkout slow?',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies InvestigationMetadata, null, 2)
    );

    // === PHASE 2: Simulate Slack bot memory (would be cleared on restart) ===
    const slackBotMemory = new Map<string, any>();
    slackBotMemory.set(sessionId, { threadTs: slackThreadTs, channel: slackChannel });

    // Verify it's in memory
    expect(slackBotMemory.has(sessionId)).toBe(true);

    // === PHASE 3: Slack bot restarts (memory cleared) ===
    slackBotMemory.clear();
    expect(slackBotMemory.size).toBe(0);

    // === PHASE 4: User sends followup - Slack bot queries daemon ===
    // This is what the Slack bot does when it receives a message in a thread
    const lookupResponse = await handleSessionLookup({ threadTs: slackThreadTs });

    // Verify daemon found the session
    expect(lookupResponse.found).toBe(true);
    expect(lookupResponse.type).toBe('investigation');
    expect(lookupResponse.sessionId).toBe(sessionId);
    expect(lookupResponse.slackThreadTs).toBe(slackThreadTs);
    expect(lookupResponse.slackChannel).toBe(slackChannel);
    expect(lookupResponse.planningState).toBe('investigating');

    // === PHASE 5: Slack bot reconstructs state from response ===
    if (lookupResponse.found) {
      const reconstructed = {
        threadTs: lookupResponse.slackThreadTs!,
        channel: lookupResponse.slackChannel!,
        shortId: lookupResponse.sessionId!.substring(4, 12),
        planningState: lookupResponse.planningState,
      };
      slackBotMemory.set(lookupResponse.sessionId!, reconstructed);
    }

    // Verify session is back in memory
    expect(slackBotMemory.has(sessionId)).toBe(true);
    expect(slackBotMemory.get(sessionId).threadTs).toBe(slackThreadTs);
    expect(slackBotMemory.get(sessionId).planningState).toBe('investigating');

    // === PHASE 6: Continue with state update ===
    const updateResponse = await handleSessionUpdate({
      sessionId,
      updates: { planningState: 'planning_discussion' },
    });
    expect(updateResponse.success).toBe(true);

    // Verify update persisted
    const finalLookup = await handleSessionLookup({ sessionId });
    expect(finalLookup.planningState).toBe('planning_discussion');
  });

  it('coding session recovery after restart (lookup by parentSessionId+repo)', async () => {
    // === Setup: Coding session created during code change ===
    const parentSessionId = 'coord-' + generateInvestigationSessionId().substring(0, 8);
    const codingSessionId = 'coding-' + generateInvestigationSessionId().substring(0, 8);
    const shortId = extractShortId(codingSessionId);
    const repo = 'live-api';
    const codingThreadTs = '1706611000.coding';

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
        slackThreadTs: codingThreadTs,
        originalChannel: 'CORIGINAL',
        originalThreadTs: '1706610000.original',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CodingSessionMetadata, null, 2)
    );

    // === Slack bot restarts - clear tracking map ===
    const codingSessionThreads = new Map<string, any>();
    codingSessionThreads.clear();

    // === User sends followup in #agent0-coding thread ===
    // Slack bot needs to find which coding session owns this thread
    const lookupResponse = await handleSessionLookup({ parentSessionId, repo });

    expect(lookupResponse.found).toBe(true);
    expect(lookupResponse.type).toBe('coding');
    expect(lookupResponse.parentSessionId).toBe(parentSessionId);
    expect(lookupResponse.slackThreadTs).toBe(codingThreadTs);

    // Slack bot can now route the message to the correct coding session
  });

  it('coding session recovery after restart (lookup by threadTs)', async () => {
    // === Setup: Coding session created during code change ===
    const parentSessionId = 'coord-' + generateInvestigationSessionId().substring(0, 8);
    const codingSessionId = 'coding-' + generateInvestigationSessionId().substring(0, 8);
    const shortId = extractShortId(codingSessionId);
    const repo = 'live-web';
    const codingThreadTs = '1706612000.coding2';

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
        slackThreadTs: codingThreadTs,
        originalChannel: 'CORIGINAL2',
        originalThreadTs: '1706611000.original2',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CodingSessionMetadata, null, 2)
    );

    // === Slack bot restarts - clear tracking map ===
    const codingSessionThreads = new Map<string, any>();
    codingSessionThreads.clear();

    // === User sends followup in #agent0-coding thread ===
    // Slack bot looks up by the coding channel threadTs directly
    // This is the KEY test - finding coding session by its slackThreadTs
    const lookupResponse = await handleSessionLookup({ threadTs: codingThreadTs });

    expect(lookupResponse.found).toBe(true);
    expect(lookupResponse.type).toBe('coding');
    expect(lookupResponse.parentSessionId).toBe(parentSessionId);
    expect(lookupResponse.slackThreadTs).toBe(codingThreadTs);
    expect(lookupResponse.repo).toBe(repo);

    // Slack bot can now route the message to the correct coding session
  });
});

/**
 * CRITICAL: Tests for coding session thread reconstruction after Slack bot restart
 *
 * These tests verify that the Slack bot can reconstruct its codingSessionThreads Map
 * from the daemon lookup response. This was the source of a bug where followups
 * in the #agent0-coding channel didn't work after Slack bot restart.
 */
describe('codingSessionThreads reconstruction after restart', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-reconstruct-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  // Type matching Slack bot's CodingSessionThread interface
  interface CodingSessionThread {
    parentSessionId: string;
    repo: string;
    codingChannelThreadTs: string;
    originalChannel: string;
    originalThreadTs: string;
    linkPosted: boolean;
  }

  it('returns all fields needed to reconstruct CodingSessionThread', async () => {
    // Setup: Create coding session with all fields
    const parentSessionId = 'coord-' + generateInvestigationSessionId().substring(0, 8);
    const codingSessionId = 'coding-' + generateInvestigationSessionId().substring(0, 8);
    const shortId = extractShortId(codingSessionId);
    const repo = 'live-api';
    const codingThreadTs = '1706620000.coding';
    const originalChannel = 'CPARENTCHAN';
    const originalThreadTs = '1706619000.parent';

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
        slackThreadTs: codingThreadTs,
        originalChannel,
        originalThreadTs,
        linkPosted: true,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CodingSessionMetadata, null, 2)
    );

    // Lookup response should include all reconstruction fields
    const response = await handleSessionLookup({ threadTs: codingThreadTs });

    expect(response.found).toBe(true);
    expect(response.type).toBe('coding');

    // Verify all fields needed for reconstruction are present
    expect(response.parentSessionId).toBe(parentSessionId);
    expect(response.repo).toBe(repo);
    expect(response.slackThreadTs).toBe(codingThreadTs);
    expect(response.originalChannel).toBe(originalChannel);
    expect(response.originalThreadTs).toBe(originalThreadTs);
    expect(response.linkPosted).toBe(true);
  });

  it('Slack bot can fully reconstruct codingSessionThreads from lookup response', async () => {
    // This simulates exactly what the Slack bot does when processing a followup
    // in the coding channel after restart

    const parentSessionId = 'coord-' + generateInvestigationSessionId().substring(0, 8);
    const codingSessionId = 'coding-' + generateInvestigationSessionId().substring(0, 8);
    const shortId = extractShortId(codingSessionId);
    const repo = 'live-api';
    const codingThreadTs = '1706621000.reconstruct';
    const originalChannel = 'CORIGCHAN';
    const originalThreadTs = '1706620000.orig';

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
        slackThreadTs: codingThreadTs,
        originalChannel,
        originalThreadTs,
        linkPosted: false,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      } satisfies CodingSessionMetadata, null, 2)
    );

    // Simulate Slack bot restart - codingSessionThreads is empty
    const codingSessionThreads = new Map<string, CodingSessionThread>();
    expect(codingSessionThreads.size).toBe(0);

    // User sends message in coding channel thread
    // Slack bot receives message with threadTs = codingThreadTs

    // Step 1: Lookup session by threadTs
    const response = await handleSessionLookup({ threadTs: codingThreadTs });
    expect(response.found).toBe(true);
    expect(response.type).toBe('coding');

    // Step 2: Reconstruct CodingSessionThread from response (as Slack bot does)
    if (response.found && response.type === 'coding' && response.slackThreadTs) {
      const threadKey = `coding-channel:${response.slackThreadTs}`;
      const threadInfo: CodingSessionThread = {
        parentSessionId: response.parentSessionId!,
        repo: response.repo!,
        codingChannelThreadTs: response.slackThreadTs,
        originalChannel: response.originalChannel || 'unknown',
        originalThreadTs: response.originalThreadTs || '',
        linkPosted: response.linkPosted ?? true,
      };
      codingSessionThreads.set(threadKey, threadInfo);
    }

    // Step 3: Verify reconstruction succeeded
    const threadKey = `coding-channel:${codingThreadTs}`;
    expect(codingSessionThreads.has(threadKey)).toBe(true);

    const reconstructed = codingSessionThreads.get(threadKey)!;
    expect(reconstructed.parentSessionId).toBe(parentSessionId);
    expect(reconstructed.repo).toBe(repo);
    expect(reconstructed.codingChannelThreadTs).toBe(codingThreadTs);
    expect(reconstructed.originalChannel).toBe(originalChannel);
    expect(reconstructed.originalThreadTs).toBe(originalThreadTs);
    expect(reconstructed.linkPosted).toBe(false);
  });

  it('handles missing optional fields with sensible defaults', async () => {
    // Coding sessions created before the fix might not have originalChannel/originalThreadTs
    const parentSessionId = 'coord-' + generateInvestigationSessionId().substring(0, 8);
    const codingSessionId = 'coding-' + generateInvestigationSessionId().substring(0, 8);
    const shortId = extractShortId(codingSessionId);
    const repo = 'live-web';
    const codingThreadTs = '1706622000.partial';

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
        slackThreadTs: codingThreadTs,
        originalChannel: '',
        originalThreadTs: '',
        // NO linkPosted
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    const response = await handleSessionLookup({ threadTs: codingThreadTs });

    expect(response.found).toBe(true);
    // Missing fields should be empty strings or undefined
    expect(response.originalChannel).toBe('');
    expect(response.originalThreadTs).toBe('');
    expect(response.linkPosted).toBeUndefined();

    // Slack bot reconstructs with defaults
    const codingSessionThreads = new Map<string, CodingSessionThread>();
    if (response.found && response.type === 'coding' && response.slackThreadTs) {
      const threadKey = `coding-channel:${response.slackThreadTs}`;
      const threadInfo: CodingSessionThread = {
        parentSessionId: response.parentSessionId!,
        repo: response.repo!,
        codingChannelThreadTs: response.slackThreadTs,
        originalChannel: response.originalChannel || 'unknown-channel',
        originalThreadTs: response.originalThreadTs || '',
        linkPosted: response.linkPosted ?? true,  // Default to true (assume already posted)
      };
      codingSessionThreads.set(threadKey, threadInfo);
    }

    const reconstructed = codingSessionThreads.get(`coding-channel:${codingThreadTs}`)!;
    expect(reconstructed.originalChannel).toBe('unknown-channel');
    expect(reconstructed.originalThreadTs).toBe('');
    expect(reconstructed.linkPosted).toBe(true);
  });
});
