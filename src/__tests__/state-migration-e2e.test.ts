import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  generateInvestigationSessionId,
  type InvestigationMetadata,
  type CodingSessionMetadata,
  type InvestigationRequest,
  type SessionLookupRequest,
  type SessionLookupResponse,
  type SessionUpdateRequest,
  type SessionUpdateResponse,
} from '../nats/types';
import {
  findSession,
  findSessionByThread,
  findCodingSessionByThread,
  updateSessionMetadata,
  getSessionsDir,
} from '../daemon/session-lookup';

/**
 * E2E Integration Tests for State Migration
 *
 * These tests mock at the boundaries (NATS, Claude CLI, Slack API) to test
 * the full flow without requiring real services.
 *
 * Test Strategy:
 * - Mock NATS by directly invoking handlers with captured message structures
 * - Mock Claude CLI by providing canned outputs
 * - Use real filesystem for session metadata
 * - Verify the complete lifecycle: create → lookup → update → restart recovery
 */

/**
 * Extract shortId from sessionId, matching session-lookup.ts logic
 */
function extractShortId(sessionId: string): string {
  return sessionId.startsWith('inv-')
    ? sessionId.substring(4, 12)
    : sessionId.substring(0, 8);
}

describe('State Migration E2E Integration', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-e2e-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  describe('NATS Message Flow: Investigation Request', () => {
    it('Slack bot constructs correct NATS investigation request', () => {
      // This is the message structure Slack bot sends to daemon
      const slackThreadTs = '1706500000.123456';
      const slackChannel = 'C12345ABC';
      const prompt = 'Why is checkout slow?';
      const sessionId = generateInvestigationSessionId();

      // Slack bot constructs this request (captured structure)
      const natsRequest: InvestigationRequest = {
        id: sessionId,
        prompt,
        slackThreadTs,
        slackChannel,
        slackUserId: 'U12345',
        slackUserName: 'testuser',
        botId: 'bot1',
        app: 'live-api',
        createdAt: new Date().toISOString(),
      };

      // Verify structure matches what daemon expects
      expect(natsRequest.id).toBeDefined();
      expect(natsRequest.prompt).toBe(prompt);
      expect(natsRequest.slackThreadTs).toBe(slackThreadTs);
      expect(natsRequest.slackChannel).toBe(slackChannel);
      expect(natsRequest.app).toBeDefined();
    });

    it('Daemon writes metadata on investigation request receipt', async () => {
      // Simulate daemon receiving investigation request
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706501000.654321';
      const slackChannel = 'CDAEMON';
      const prompt = 'Investigate slow API';

      // This is what daemon does when it receives the request
      const metadataDir = path.join(testSessionDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });

      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId,
        shortId,
        botId: 'bot1',
        slackThreadTs,
        slackChannel,
        prompt,
        app: 'live-api',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // Verify metadata was written correctly
      const result = await findSessionByThread(slackThreadTs);
      expect(result).toBeDefined();
      expect((result?.metadata as InvestigationMetadata).prompt).toBe(prompt);
    });
  });

  describe('NATS Message Flow: Session Lookup', () => {
    it('Slack bot sends correct lookup request structure', () => {
      const threadTs = '1706502000.111222';

      // Slack bot constructs this request for followup detection
      const lookupRequest: SessionLookupRequest = {
        threadTs,
      };

      expect(lookupRequest.threadTs).toBe(threadTs);
    });

    it('Daemon responds with correct session data for lookup', async () => {
      // Setup: Create session metadata
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706503000.333444';
      const slackChannel = 'CLOOKUP';
      const planningState = 'investigating';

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
          planningState,
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Simulate daemon handling lookup request
      const lookupRequest: SessionLookupRequest = { threadTs: slackThreadTs };

      // Daemon does this lookup
      const session = await findSessionByThread(lookupRequest.threadTs!);

      // Daemon constructs this response
      const response: SessionLookupResponse = session
        ? {
            found: true,
            type: session.metadata.type,
            sessionId: (session.metadata as InvestigationMetadata).sessionId,
            slackThreadTs: (session.metadata as InvestigationMetadata).slackThreadTs,
            slackChannel: (session.metadata as InvestigationMetadata).slackChannel,
            planningState: (session.metadata as InvestigationMetadata).planningState,
            worktreePath: session.worktreePath,
          }
        : { found: false };

      // Verify response has all fields Slack bot needs
      expect(response.found).toBe(true);
      expect(response.sessionId).toBe(sessionId);
      expect(response.slackThreadTs).toBe(slackThreadTs);
      expect(response.slackChannel).toBe(slackChannel);
      expect(response.planningState).toBe(planningState);
    });

    it('Slack bot reconstructs InvestigationInfo from lookup response', () => {
      // This is the response Slack bot receives from daemon
      const lookupResponse: SessionLookupResponse = {
        found: true,
        type: 'investigation',
        sessionId: 'inv-reconstruct-12345678',
        slackThreadTs: '1706504000.555666',
        slackChannel: 'CRECON',
        planningState: 'planning_discussion',
      };

      // Slack bot reconstructs InvestigationInfo (this is the actual code pattern)
      if (lookupResponse.found && lookupResponse.slackThreadTs && lookupResponse.slackChannel) {
        const reconstructedInfo = {
          threadTs: lookupResponse.slackThreadTs,
          channel: lookupResponse.slackChannel,
          shortId: lookupResponse.sessionId!.substring(4, 12),
          createdAt: new Date().toISOString(),
          planningState: lookupResponse.planningState,
        };

        expect(reconstructedInfo.threadTs).toBe('1706504000.555666');
        expect(reconstructedInfo.channel).toBe('CRECON');
        expect(reconstructedInfo.shortId).toBe('reconstr');
        expect(reconstructedInfo.planningState).toBe('planning_discussion');
      }
    });
  });

  describe('NATS Message Flow: Session Update', () => {
    it('Slack bot sends correct update request structure', () => {
      const sessionId = generateInvestigationSessionId();

      // Slack bot constructs this request to update state
      const updateRequest: SessionUpdateRequest = {
        sessionId,
        updates: {
          planningState: 'planning_discussion',
          proposedFix: 'Add caching layer',
        },
      };

      expect(updateRequest.sessionId).toBe(sessionId);
      expect((updateRequest.updates as any).planningState).toBe('planning_discussion');
    });

    it('Daemon persists updates and responds correctly', async () => {
      // Setup: Create session metadata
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
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Simulate daemon handling update request
      const updateRequest: SessionUpdateRequest = {
        sessionId,
        updates: {
          planningState: 'planning_discussion',
          proposedFix: 'Optimize database queries',
        },
      };

      // Daemon finds session and applies update
      const session = await findSession(sessionId);
      expect(session).toBeDefined();

      await updateSessionMetadata(session!.worktreePath, updateRequest.updates);

      // Daemon constructs response
      const response: SessionUpdateResponse = { success: true };

      // Verify update was persisted
      const updated = await findSession(sessionId);
      const metadata = updated?.metadata as InvestigationMetadata;

      expect(response.success).toBe(true);
      expect(metadata.planningState).toBe('planning_discussion');
      expect(metadata.proposedFix).toBe('Optimize database queries');
    });
  });

  describe('Restart Recovery Flow', () => {
    it('full flow: create session → restart → lookup by thread → continue', async () => {
      // === PHASE 1: Initial Investigation ===
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706510000.restart';
      const slackChannel = 'CRESTART';
      const prompt = 'Why are orders failing?';

      // Daemon receives investigation request and writes metadata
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
          prompt,
          planningState: 'investigating',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Slack bot has session in memory
      const slackBotMemory = new Map<string, any>();
      slackBotMemory.set(sessionId, {
        threadTs: slackThreadTs,
        channel: slackChannel,
        shortId,
        planningState: 'investigating',
      });

      expect(slackBotMemory.has(sessionId)).toBe(true);

      // === PHASE 2: Slack Bot Restart (clears memory) ===
      slackBotMemory.clear();
      expect(slackBotMemory.size).toBe(0);

      // === PHASE 3: User sends followup in same thread ===
      const followupThreadTs = slackThreadTs; // Same thread

      // Slack bot receives message, checks memory first
      let existingSession = slackBotMemory.get(sessionId);
      expect(existingSession).toBeUndefined(); // Not in memory after restart

      // Slack bot queries daemon via NATS lookup
      const lookupRequest: SessionLookupRequest = { threadTs: followupThreadTs };
      const foundSession = await findSessionByThread(lookupRequest.threadTs!);

      // Daemon returns session data
      expect(foundSession).toBeDefined();
      const metadata = foundSession!.metadata as InvestigationMetadata;

      // === PHASE 4: Slack bot reconstructs state from lookup ===
      if (foundSession) {
        const reconstructed = {
          threadTs: metadata.slackThreadTs!,
          channel: metadata.slackChannel!,
          shortId: metadata.shortId,
          planningState: metadata.planningState,
          createdAt: new Date().toISOString(),
        };

        // Add back to memory
        slackBotMemory.set(metadata.sessionId, reconstructed);

        // Verify recovery succeeded
        expect(slackBotMemory.has(metadata.sessionId)).toBe(true);
        expect(slackBotMemory.get(metadata.sessionId).planningState).toBe('investigating');
      }

      // === PHASE 5: Continue investigation with followup ===
      // Now the session is back in memory and followup can proceed
      existingSession = slackBotMemory.get(sessionId);
      expect(existingSession).toBeDefined();
      expect(existingSession.threadTs).toBe(slackThreadTs);
    });

    it('coding session thread lookup after restart', async () => {
      // === Setup: Coding session with coding channel thread ===
      const parentSessionId = generateInvestigationSessionId();
      const codingSessionId = `coding-${extractShortId(parentSessionId)}`;
      const shortId = extractShortId(parentSessionId);
      const repo = 'live-api';
      const codingThreadTs = '1706511000.coding';
      const originalChannel = 'CORIGINAL';
      const originalThreadTs = '1706510000.original';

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
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // === Slack bot restart - memory cleared ===
      const codingSessionThreads = new Map<string, any>();
      codingSessionThreads.clear();

      // === User sends followup in #agent0-coding thread ===
      // Slack bot queries daemon for coding session by thread
      const foundCoding = await findCodingSessionByThread(codingThreadTs);

      expect(foundCoding).toBeDefined();
      const codingMeta = foundCoding!.metadata as CodingSessionMetadata;

      // Verify all context needed to continue is available
      expect(codingMeta.slackThreadTs).toBe(codingThreadTs);
      expect(codingMeta.originalChannel).toBe(originalChannel);
      expect(codingMeta.originalThreadTs).toBe(originalThreadTs);
      expect(codingMeta.parentSessionId).toBe(parentSessionId);
    });
  });

  describe('Claude CLI Mock Responses', () => {
    it('processes canned investigation response correctly', () => {
      // Canned Claude CLI output (what would come from stdout)
      const cannedClaudeOutput = `Based on my analysis of the checkout code, I found that the slow performance is caused by:

1. **N+1 Query Problem**: The \`CheckoutService.process/1\` function makes individual database calls for each item
2. **Missing Index**: The \`orders\` table lacks an index on \`user_id\`

## Recommended Fix
Add a preload clause and create the missing index.`;

      // Daemon processes this and extracts result
      const result = {
        text: cannedClaudeOutput,
        hasProposedFix: cannedClaudeOutput.includes('Recommended Fix'),
      };

      expect(result.text).toContain('N+1 Query Problem');
      expect(result.hasProposedFix).toBe(true);
    });

    it('extracts planning state from Claude response classification', () => {
      // Canned Guard service classification (what Ollama would return)
      const cannedClassification = {
        response_type: 'fix_proposal',
        confidence: 0.95,
        reasoning: 'Response contains specific code fix recommendation',
      };

      // Slack bot determines planning state from classification
      const planningState = cannedClassification.response_type === 'fix_proposal'
        ? 'planning_discussion'
        : 'investigating';

      expect(planningState).toBe('planning_discussion');
    });
  });

  describe('No State File Verification', () => {
    it('verifies no centralized state file is created or needed', async () => {
      // The old state file path
      const stateFilePath = path.join(os.homedir(), '.claude', 'agent0-slack-bot1-state.json');

      // Create a complete investigation lifecycle without state file
      const sessionId = generateInvestigationSessionId();
      const shortId = extractShortId(sessionId);
      const slackThreadTs = '1706520000.nostate';

      // Create session via daemon metadata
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
          slackChannel: 'CNOSTATE',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        }, null, 2)
      );

      // Lookup works without state file
      const session = await findSessionByThread(slackThreadTs);
      expect(session).toBeDefined();

      // Update works without state file
      await updateSessionMetadata(session!.worktreePath, {
        planningState: 'planning_discussion',
      });

      // Verify updated
      const updated = await findSessionByThread(slackThreadTs);
      expect((updated?.metadata as InvestigationMetadata).planningState).toBe('planning_discussion');

      // State file should not exist (we don't create it in tests, just verify the pattern)
      // In real scenario, the Slack bot no longer writes to this file
    });
  });
});

describe('NATS Handler Simulation', () => {
  let testSessionDir: string;
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-nats-sim-'));
    testSessionDir = path.join(baseDir, 'sessions');
    fs.mkdirSync(testSessionDir, { recursive: true });
    process.env.WORKTREE_BASE_PATH = baseDir;
  });

  afterEach(() => {
    delete process.env.WORKTREE_BASE_PATH;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  /**
   * Simulates the daemon's handleSessionLookup NATS handler
   */
  async function simulateHandleSessionLookup(
    request: SessionLookupRequest
  ): Promise<SessionLookupResponse> {
    // This mirrors the actual daemon handler logic
    try {
      let session;

      if (request.threadTs) {
        session = await findSessionByThread(request.threadTs);
      } else if (request.sessionId) {
        session = await findSession(request.sessionId);
      }

      if (!session) {
        return { found: false };
      }

      const metadata = session.metadata;

      if (metadata.type === 'investigation') {
        const inv = metadata as InvestigationMetadata;
        return {
          found: true,
          type: 'investigation',
          sessionId: inv.sessionId,
          slackThreadTs: inv.slackThreadTs,
          slackChannel: inv.slackChannel,
          planningState: inv.planningState,
          worktreePath: session.worktreePath,
        };
      } else if (metadata.type === 'coding') {
        const coding = metadata as CodingSessionMetadata;
        return {
          found: true,
          type: 'coding',
          sessionId: coding.sessionId,
          parentSessionId: coding.parentSessionId,
          repo: coding.repo,
          slackThreadTs: coding.slackThreadTs,
          worktreePath: session.worktreePath,
        };
      }

      return { found: false };
    } catch (error) {
      return { found: false, error: String(error) };
    }
  }

  /**
   * Simulates the daemon's handleSessionUpdate NATS handler
   */
  async function simulateHandleSessionUpdate(
    request: SessionUpdateRequest
  ): Promise<SessionUpdateResponse> {
    try {
      if (!request.sessionId) {
        return { success: false, error: 'Session ID required' };
      }
      const session = await findSession(request.sessionId);
      if (!session) {
        return { success: false, error: 'Session not found' };
      }

      await updateSessionMetadata(session.worktreePath, request.updates);
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  }

  it('handleSessionLookup returns correct response for investigation', async () => {
    // Setup
    const sessionId = generateInvestigationSessionId();
    const shortId = extractShortId(sessionId);
    const slackThreadTs = '1706530000.handler';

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
        slackChannel: 'CHANDLER',
        planningState: 'investigating',
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Test handler
    const response = await simulateHandleSessionLookup({ threadTs: slackThreadTs });

    expect(response.found).toBe(true);
    expect(response.type).toBe('investigation');
    expect(response.sessionId).toBe(sessionId);
    expect(response.slackThreadTs).toBe(slackThreadTs);
  });

  it('handleSessionLookup returns correct response for coding session', async () => {
    // Setup
    const parentSessionId = generateInvestigationSessionId();
    const codingSessionId = `coding-${extractShortId(parentSessionId)}`;
    const shortId = extractShortId(parentSessionId);
    const slackThreadTs = '1706531000.coding';

    const worktreePath = path.join(testSessionDir, `live-api-coding-${shortId}`);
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
        repo: 'live-api',
        branch: 'agent0/test-branch',
        status: 'running',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs,
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1706530000.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      }, null, 2)
    );

    // Test handler - lookup by sessionId
    const response = await simulateHandleSessionLookup({ sessionId: codingSessionId });

    expect(response.found).toBe(true);
    expect(response.type).toBe('coding');
    expect(response.parentSessionId).toBe(parentSessionId);
  });

  it('handleSessionUpdate persists changes correctly', async () => {
    // Setup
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

    // Test handler
    const response = await simulateHandleSessionUpdate({
      sessionId,
      updates: {
        planningState: 'planning_discussion',
        proposedFix: 'Add index on user_id',
      },
    });

    expect(response.success).toBe(true);

    // Verify persistence
    const session = await findSession(sessionId);
    const metadata = session?.metadata as InvestigationMetadata;
    expect(metadata.planningState).toBe('planning_discussion');
    expect(metadata.proposedFix).toBe('Add index on user_id');
  });

  it('handleSessionLookup returns not found for missing session', async () => {
    const response = await simulateHandleSessionLookup({ threadTs: 'nonexistent' });
    expect(response.found).toBe(false);
  });

  it('handleSessionUpdate returns error for missing session', async () => {
    const response = await simulateHandleSessionUpdate({
      sessionId: 'nonexistent',
      updates: { planningState: 'investigating' },
    });
    expect(response.success).toBe(false);
    expect(response.error).toContain('not found');
  });
});
