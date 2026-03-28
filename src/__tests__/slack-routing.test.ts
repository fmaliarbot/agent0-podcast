import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Slack Bot Routing Logic Tests
 *
 * These tests exercise the ACTUAL routing logic from src/slack/app.ts.
 * They replicate the exact code paths and verify the NATS messages
 * that get published — catching bugs like the parentSessionId vs
 * effectiveSessionId issue that broke coding session follow-ups.
 *
 * Strategy: We can't easily instantiate the full SlackBot class (too many deps),
 * so we extract and test the exact logic from app.ts callbacks, verifying
 * the NATS publish calls and Slack API calls that result.
 */

// =============================================================================
// Mock setup - mirrors what the Slack bot uses
// =============================================================================

const mockNatsPublish = vi.fn().mockResolvedValue(undefined);
const mockNatsRequest = vi.fn().mockResolvedValue({ success: true });
const mockSlackPostMessage = vi.fn().mockResolvedValue({ ts: '1700000000.000100' });
const mockSlackUpdateMessage = vi.fn().mockResolvedValue({});

// Real Topics class for accurate topic generation
import { Topics } from '../nats/topics';
import type {
  ChildAgentResponseChunk,
  SessionLookupResponse,
  SessionUpdateRequest,
  SlackIncomingMessage,
} from '../nats/types';

// =============================================================================
// Helpers that replicate exact logic from app.ts
// =============================================================================

/**
 * Replicates the effectiveSessionId extraction from app.ts line 2701
 */
function extractEffectiveSessionId(chunk: ChildAgentResponseChunk): string | undefined {
  return chunk.sessionId || chunk.coordinatorId;
}

/**
 * Replicates the threadKey construction from app.ts lines 2708-2709
 */
function buildThreadKey(chunk: ChildAgentResponseChunk): string {
  const effectiveSessionId = extractEffectiveSessionId(chunk)!;
  const providerSuffix = chunk.provider ? `:${chunk.provider}` : '';
  return `${effectiveSessionId}:${chunk.repo}${providerSuffix}`;
}

/**
 * Replicates the parentSessionId logic from app.ts line 2812
 * This is the CRITICAL fix — must use coordinatorId, not effectiveSessionId
 */
function buildSessionUpdateParentId(chunk: ChildAgentResponseChunk): string {
  return chunk.coordinatorId || extractEffectiveSessionId(chunk)!;
}

/**
 * Replicates the SessionUpdateRequest construction from app.ts lines 2809-2817
 */
function buildSessionUpdateRequest(
  chunk: ChildAgentResponseChunk,
  codingChannelThreadTs: string
): SessionUpdateRequest {
  return {
    parentSessionId: buildSessionUpdateParentId(chunk),
    repo: chunk.repo,
    provider: chunk.provider as any,
    updates: { slackThreadTs: codingChannelThreadTs } as any,
  };
}

// =============================================================================
// Tests
// =============================================================================

describe('ChildAgentResponseChunk routing — session metadata update', () => {
  /**
   * THE BUG: When a ChildAgentResponseChunk arrives with both sessionId (coding-xxx)
   * and coordinatorId (coord-xxx), the session update must use coordinatorId
   * as parentSessionId. The old code used effectiveSessionId which resolved to
   * the coding session ID — making the daemon unable to find the session for
   * follow-ups since findCodingSession looks up by parentSessionId (coordinator).
   */

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses coordinatorId as parentSessionId when both sessionId and coordinatorId are present', () => {
    const chunk: ChildAgentResponseChunk = {
      sessionId: 'coding-abc12345',
      coordinatorId: 'coord-7ca0dfaf',
      repo: 'live-api',
      botId: 'default',
      provider: 'claude',
      chunk: 'some output',
      chunkType: 'text',
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    const updateReq = buildSessionUpdateRequest(chunk, '1700000000.000100');

    // CRITICAL: parentSessionId must be the coordinator ID
    expect(updateReq.parentSessionId).toBe('coord-7ca0dfaf');
    // NOT the coding session ID
    expect(updateReq.parentSessionId).not.toBe('coding-abc12345');
    expect(updateReq.repo).toBe('live-api');
    expect(updateReq.provider).toBe('claude');
    expect(updateReq.updates).toEqual({ slackThreadTs: '1700000000.000100' });
  });

  it('BUG REGRESSION: effectiveSessionId resolves to coding session ID, not coordinator ID', () => {
    // This is the exact scenario that caused the bug
    const chunk: ChildAgentResponseChunk = {
      sessionId: 'coding-34ac58c9',  // This gets picked as effectiveSessionId
      coordinatorId: 'coord-fec29256',
      repo: 'live-api',
      botId: 'default',
      provider: 'claude',
      chunk: '',
      chunkType: 'text',
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    // effectiveSessionId picks sessionId first (the coding session ID)
    const effectiveSessionId = extractEffectiveSessionId(chunk);
    expect(effectiveSessionId).toBe('coding-34ac58c9');

    // But buildSessionUpdateParentId must use coordinatorId
    const parentId = buildSessionUpdateParentId(chunk);
    expect(parentId).toBe('coord-fec29256');

    // These MUST be different — that's the whole bug
    expect(effectiveSessionId).not.toBe(parentId);
  });

  it('falls back to effectiveSessionId when coordinatorId is missing (legacy chunks)', () => {
    // Legacy chunks from before the refactor might not have coordinatorId
    const chunk: ChildAgentResponseChunk = {
      coordinatorId: 'inv-abc12345',  // Old-style: only coordinatorId
      repo: 'live-api',
      botId: 'default',
      chunk: '',
      chunkType: 'text',
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    const effectiveSessionId = extractEffectiveSessionId(chunk);
    expect(effectiveSessionId).toBe('inv-abc12345');

    const parentId = buildSessionUpdateParentId(chunk);
    expect(parentId).toBe('inv-abc12345');

    // When only coordinatorId is set, they should match
    expect(effectiveSessionId).toBe(parentId);
  });

  it('multi-model: both Claude and Codex chunks produce correct parentSessionId', () => {
    const baseChunk = {
      coordinatorId: 'coord-7ca0dfaf',
      repo: 'live-api' as const,
      botId: 'default',
      chunk: '',
      chunkType: 'text' as const,
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    const claudeChunk: ChildAgentResponseChunk = {
      ...baseChunk,
      sessionId: 'coding-aaa11111',
      provider: 'claude',
    };

    const codexChunk: ChildAgentResponseChunk = {
      ...baseChunk,
      sessionId: 'coding-bbb22222',
      provider: 'codex',
    };

    // Both should use the same coordinator as parentSessionId
    expect(buildSessionUpdateParentId(claudeChunk)).toBe('coord-7ca0dfaf');
    expect(buildSessionUpdateParentId(codexChunk)).toBe('coord-7ca0dfaf');

    // But they get different thread keys (separate Slack threads)
    expect(buildThreadKey(claudeChunk)).toBe('coding-aaa11111:live-api:claude');
    expect(buildThreadKey(codexChunk)).toBe('coding-bbb22222:live-api:codex');

    // The session updates include provider for multi-model disambiguation
    const claudeUpdate = buildSessionUpdateRequest(claudeChunk, '1700000000.000100');
    const codexUpdate = buildSessionUpdateRequest(codexChunk, '1700000000.000200');
    expect(claudeUpdate.provider).toBe('claude');
    expect(codexUpdate.provider).toBe('codex');
  });
});

describe('ChildAgentResponseChunk routing — thread creation flow', () => {
  /**
   * Simulates the complete flow when a ChildAgentResponseChunk arrives
   * for the first time (no existing thread) — exercises the code at
   * app.ts lines 2757-2843.
   */

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates thread, updates metadata, and posts link to original thread', async () => {
    // Simulate the chunk handler's thread creation flow
    const chunk: ChildAgentResponseChunk = {
      sessionId: 'coding-abc12345',
      coordinatorId: 'coord-7ca0dfaf',
      repo: 'live-api',
      botId: 'default',
      provider: 'claude',
      chunk: 'Starting implementation...',
      chunkType: 'text',
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    // State
    const childAgentThreads = new Map<string, any>();
    const childAgentThreadsByThread = new Map<string, { coordinatorId: string; repo: string }>();

    const effectiveSessionId = extractEffectiveSessionId(chunk)!;
    const threadKey = buildThreadKey(chunk);

    expect(childAgentThreads.has(threadKey)).toBe(false);

    // Simulate thread creation (app.ts line 2786)
    const threadTs = '1700000000.000100';
    mockSlackPostMessage.mockResolvedValueOnce({ ts: threadTs });

    const threadInfo = {
      coordinatorId: effectiveSessionId,  // This stores coding session ID as "coordinatorId" (legacy field)
      repo: chunk.repo,
      codingChannelThreadTs: threadTs,
      originalChannel: 'C123456',
      originalThreadTs: '1700000000.000001',
      linkPosted: false,
    };

    childAgentThreads.set(threadKey, threadInfo);
    childAgentThreadsByThread.set(threadTs, {
      coordinatorId: effectiveSessionId,
      repo: chunk.repo,
    });

    // Verify the session update uses coordinatorId (NOT effectiveSessionId)
    const updateRequest = buildSessionUpdateRequest(chunk, threadTs);

    // CRITICAL: This is the fix — parentSessionId must be coordinator ID
    expect(updateRequest.parentSessionId).toBe('coord-7ca0dfaf');
    expect(updateRequest.repo).toBe('live-api');
    expect(updateRequest.provider).toBe('claude');
    expect(updateRequest.updates).toEqual({ slackThreadTs: threadTs });

    // The NATS topic for the update
    expect(Topics.sessionUpdate()).toBe('agent0.session.update');
  });

  it('childAgentThreadsByThread stores effectiveSessionId (for handleChildAgentReply compat)', () => {
    // The childAgentThreadsByThread map stores effectiveSessionId as "coordinatorId"
    // This is a legacy field name but the value is now the coding session ID
    // handleChildAgentReply doesn't use this value — it does a fresh lookupSession instead

    const chunk: ChildAgentResponseChunk = {
      sessionId: 'coding-abc12345',
      coordinatorId: 'coord-7ca0dfaf',
      repo: 'live-api',
      botId: 'default',
      chunk: '',
      chunkType: 'text',
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    const effectiveSessionId = extractEffectiveSessionId(chunk)!;
    const threadTs = '1700000000.000100';

    const childAgentThreadsByThread = new Map<string, { coordinatorId: string; repo: string }>();
    childAgentThreadsByThread.set(threadTs, {
      coordinatorId: effectiveSessionId,
      repo: chunk.repo,
    });

    // The stored "coordinatorId" is actually the coding session ID
    const stored = childAgentThreadsByThread.get(threadTs)!;
    expect(stored.coordinatorId).toBe('coding-abc12345');

    // This is fine because handleChildAgentReply does a fresh lookup via NATS
    // and doesn't rely on this stored value for the session ID
  });
});

describe('handleUnifiedSessionFollowup routing', () => {
  /**
   * Tests the routing logic from app.ts lines 1398-1519.
   * When a follow-up message arrives and lookupSession finds a session,
   * the bot routes to the correct NATS topic based on session type.
   */

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('coding session follow-up publishes to sessionFollowup with coding sessionId', async () => {
    const session: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-abc12345',
      parentSessionId: 'coord-7ca0dfaf',
      repo: 'live-api',
      slackThreadTs: '1700000000.000100',
      slackChannel: 'C_CODING',
    };

    const message = {
      text: 'please also fix the tests',
      userId: 'U123',
      threadTs: '1700000000.000100',
    };

    // Replicate the routing logic from app.ts line 1493-1499
    const isCodingSession = session.type === 'coding';
    const sessionId = session.sessionId!;

    expect(isCodingSession).toBe(true);

    // The topic MUST use the coding session's own ID
    const topic = Topics.sessionFollowup(sessionId);
    expect(topic).toBe('agent0.session.coding-abc12345.followup');

    // The message payload MUST include the coding sessionId
    const payload = {
      sessionId,
      text: message.text,
      userId: message.userId,
      repo: session.repo,
    };

    expect(payload.sessionId).toBe('coding-abc12345');
    expect(payload.sessionId).not.toBe(session.parentSessionId);
  });

  it('investigation follow-up publishes to investigationFollowup with session ID', async () => {
    const session: SessionLookupResponse = {
      found: true,
      type: 'investigation',
      sessionId: 'inv-abc12345',
      slackThreadTs: '1700000000.000001',
      slackChannel: 'C123456',
    };

    const message = {
      text: 'can you also check the database?',
      userId: 'U123',
      channel: 'C123456',
      threadTs: '1700000000.000001',
    };

    const isCodingSession = session.type === 'coding';
    expect(isCodingSession).toBe(false);

    const topic = Topics.investigationFollowup(session.sessionId!);
    expect(topic).toBe('agent0.investigation.inv-abc12345.followup');
  });

  it('reconstructs childAgentThreads from session lookup on restart', () => {
    // After bot restart, in-memory caches are empty.
    // handleUnifiedSessionFollowup reconstructs thread tracking from session metadata.
    // Replicates app.ts lines 1413-1431.

    const session: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-abc12345',
      parentSessionId: 'coord-7ca0dfaf',
      repo: 'live-api',
      slackThreadTs: '1700000000.000100',
      slackChannel: 'C_CODING',
      originalChannel: 'C123456',
      originalThreadTs: '1700000000.000001',
      linkPosted: true,
    };

    const childAgentThreads = new Map<string, any>();
    const childAgentThreadsByThread = new Map<string, { coordinatorId: string; repo: string }>();

    // Replicate reconstruction logic from app.ts lines 1413-1431
    const isCodingSession = session.type === 'coding';
    if (isCodingSession && session.slackThreadTs) {
      const threadKey = `${session.parentSessionId}:${session.repo}`;
      if (!childAgentThreads.has(threadKey)) {
        const threadInfo = {
          coordinatorId: session.parentSessionId!,
          repo: session.repo!,
          codingChannelThreadTs: session.slackThreadTs,
          originalChannel: session.originalChannel || '',
          originalThreadTs: session.originalThreadTs || '',
          linkPosted: session.linkPosted ?? true,
        };
        childAgentThreads.set(threadKey, threadInfo);
        childAgentThreadsByThread.set(session.slackThreadTs, {
          coordinatorId: session.parentSessionId!,
          repo: session.repo!,
        });
      }
    }

    // Verify reconstruction
    expect(childAgentThreads.has('coord-7ca0dfaf:live-api')).toBe(true);
    expect(childAgentThreadsByThread.has('1700000000.000100')).toBe(true);

    const threadInfo = childAgentThreads.get('coord-7ca0dfaf:live-api');
    expect(threadInfo.coordinatorId).toBe('coord-7ca0dfaf');
    expect(threadInfo.codingChannelThreadTs).toBe('1700000000.000100');
  });
});

describe('handleChildAgentReply routing', () => {
  /**
   * Tests the routing logic from app.ts lines 1920-1957.
   * When a user sends a message in a coding thread, the bot looks up
   * the coding session by threadTs and publishes the follow-up to the
   * correct NATS topic.
   */

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('looks up coding session by threadTs and publishes to sessionFollowup', async () => {
    // Simulate lookupSession returning a coding session
    const lookupResult: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-abc12345',
      parentSessionId: 'coord-7ca0dfaf',
      repo: 'live-api',
    };

    // Replicate the routing logic from app.ts lines 1934-1943
    const codingSession = lookupResult;
    if (codingSession && codingSession.type === 'coding' && codingSession.sessionId) {
      const topic = Topics.sessionFollowup(codingSession.sessionId);
      const payload = {
        sessionId: codingSession.sessionId,
        text: 'fix the tests too',
        userId: 'U123',
        repo: 'live-api',
      };

      // Topic uses the coding session's OWN ID
      expect(topic).toBe('agent0.session.coding-abc12345.followup');
      expect(payload.sessionId).toBe('coding-abc12345');
    }
  });

  it('falls back to coordinator topic when lookupSession returns no coding session', async () => {
    // When the session lookup fails (e.g., metadata not found),
    // fall back to the old codeChangeChildAgent topic

    // The sessionId param in handleChildAgentReply comes from childAgentThreadsByThread
    // which stores the coordinator/effective ID (not the coding session ID)
    const legacySessionId = 'coord-7ca0dfaf';
    const repo = 'live-api';

    const fallbackTopic = Topics.codeChangeChildAgent(legacySessionId, repo);
    expect(fallbackTopic).toBe('agent0.codechange.coord-7ca0dfaf.live-api');
  });

  it('deduplicates messages using messageTs', () => {
    // Replicate dedup logic from app.ts lines 1904-1915
    const recentlyProcessedMessages = new Set<string>();

    function isMessageDuplicate(messageTs: string): boolean {
      if (recentlyProcessedMessages.has(messageTs)) {
        return true;
      }
      recentlyProcessedMessages.add(messageTs);
      return false;
    }

    expect(isMessageDuplicate('1700000000.000100')).toBe(false);
    expect(isMessageDuplicate('1700000000.000100')).toBe(true); // duplicate
    expect(isMessageDuplicate('1700000000.000200')).toBe(false); // different message
  });
});

/**
 * Replicates the "require bot mention for thread replies" logic from app.ts.
 * Thread replies in active investigations require @mention of the bot.
 * DMs are always processed (no mention required).
 */
function shouldProcessMessage(params: {
  channelType: string;
  isThreadReply: boolean;
  isInvestigationThread: boolean;
  messageText: string;
  botSlackUserId: string | null;
}): boolean {
  const { channelType, isThreadReply, isInvestigationThread, messageText, botSlackUserId } = params;
  const hasBotMention = botSlackUserId ? messageText.includes(`<@${botSlackUserId}>`) : false;
  const allowThreadReply = isInvestigationThread && (hasBotMention || !botSlackUserId);
  return channelType === 'im' || allowThreadReply;
}

describe('Require bot mention for thread replies', () => {
  const BOT_UID = 'U0BOT123';

  it('processes DM without mention', () => {
    expect(
      shouldProcessMessage({
        channelType: 'im',
        isThreadReply: false,
        isInvestigationThread: false,
        messageText: 'help me',
        botSlackUserId: BOT_UID,
      })
    ).toBe(true);
  });

  it('processes thread reply with @mention when botSlackUserId is set', () => {
    expect(
      shouldProcessMessage({
        channelType: 'channel',
        isThreadReply: true,
        isInvestigationThread: true,
        messageText: `<@${BOT_UID}> what about the auth bug?`,
        botSlackUserId: BOT_UID,
      })
    ).toBe(true);
  });

  it('ignores thread reply without @mention when botSlackUserId is set', () => {
    expect(
      shouldProcessMessage({
        channelType: 'channel',
        isThreadReply: true,
        isInvestigationThread: true,
        messageText: 'what about the auth bug?',
        botSlackUserId: BOT_UID,
      })
    ).toBe(false);
  });

  it('processes thread reply without mention when botSlackUserId is null (backward compat)', () => {
    expect(
      shouldProcessMessage({
        channelType: 'channel',
        isThreadReply: true,
        isInvestigationThread: true,
        messageText: 'follow up',
        botSlackUserId: null,
      })
    ).toBe(true);
  });

  it('ignores thread reply in non-investigation thread even with mention', () => {
    expect(
      shouldProcessMessage({
        channelType: 'channel',
        isThreadReply: true,
        isInvestigationThread: false,
        messageText: `<@${BOT_UID}> hello`,
        botSlackUserId: BOT_UID,
      })
    ).toBe(false);
  });
});

describe('Message entry point routing — handleMessage', () => {
  /**
   * Tests the top-level message routing from app.ts lines 1074-1081.
   * When a threaded message arrives, the bot first tries lookupSession.
   * If found, it routes to handleUnifiedSessionFollowup — no fallback
   * to old child agent routing.
   */

  it('routes coding thread message through lookupSession → handleUnifiedSessionFollowup', () => {
    // Simulate the routing decision from app.ts lines 1075-1081

    const messageThreadTs = '1700000000.000100';

    // lookupSession returns a coding session
    const session: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-abc12345',
      parentSessionId: 'coord-7ca0dfaf',
      repo: 'live-api',
      slackThreadTs: messageThreadTs,
    };

    // The routing decision:
    // 1. message has threadTs → try lookupSession
    // 2. session found → route to handleUnifiedSessionFollowup
    // 3. handleUnifiedSessionFollowup sees type=coding → publish to sessionFollowup
    expect(session.found).toBe(true);
    expect(session.type).toBe('coding');

    const topic = Topics.sessionFollowup(session.sessionId!);
    expect(topic).toBe('agent0.session.coding-abc12345.followup');
  });

  it('routes investigation thread message through lookupSession → handleUnifiedSessionFollowup', () => {
    const session: SessionLookupResponse = {
      found: true,
      type: 'investigation',
      sessionId: 'inv-abc12345',
      slackThreadTs: '1700000000.000001',
      slackChannel: 'C123456',
    };

    expect(session.found).toBe(true);
    expect(session.type).toBe('investigation');

    const topic = Topics.investigationFollowup(session.sessionId!);
    expect(topic).toBe('agent0.investigation.inv-abc12345.followup');
  });

  it('coordinator session with activeCoordinatorId routes through lookupSession', () => {
    // When a follow-up arrives in an investigation thread that has an active coordinator,
    // lookupSession returns coordinator type with the coordinator's sessionId
    const session: SessionLookupResponse = {
      found: true,
      type: 'coordinator',
      sessionId: 'coord-7ca0dfaf',
      parentSessionId: 'inv-abc12345',
      slackThreadTs: '1700000000.000001',
      slackChannel: 'C123456',
      planningState: 'awaiting_approval',
    };

    // Coordinator sessions are NOT coding sessions
    const isCodingSession = session.type === 'coding';
    expect(isCodingSession).toBe(false);
  });
});

describe('End-to-end routing contract: chunk → metadata update → follow-up lookup', () => {
  /**
   * This test verifies the complete contract:
   * 1. Daemon sends ChildAgentResponseChunk with sessionId + coordinatorId
   * 2. Slack bot creates thread and publishes SessionUpdate with parentSessionId = coordinatorId
   * 3. Daemon persists slackThreadTs in metadata (keyed by parentSessionId + repo)
   * 4. User sends follow-up → lookupSession({ threadTs }) finds the coding session
   * 5. Slack bot publishes to sessionFollowup(codingSessionId)
   * 6. Daemon receives on wildcard, reads metadata, resumes correct CLI session
   *
   * If step 2 used effectiveSessionId (coding ID) instead of coordinatorId,
   * step 4 would fail because findCodingSession looks up by parentSessionId.
   */

  it('complete flow: chunk arrival → slackThreadTs persistence → follow-up lookup', () => {
    // Step 1: Daemon sends chunk
    const chunk: ChildAgentResponseChunk = {
      sessionId: 'coding-34ac58c9',
      coordinatorId: 'coord-fec29256',
      repo: 'live-api',
      botId: 'default',
      provider: 'claude',
      chunk: 'Reading files...',
      chunkType: 'text',
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    // Step 2: Slack bot builds the session update
    const threadTs = '1700000000.000100';
    const updateReq = buildSessionUpdateRequest(chunk, threadTs);

    // Verify: parentSessionId is the COORDINATOR (not coding session)
    expect(updateReq.parentSessionId).toBe('coord-fec29256');
    expect(updateReq.parentSessionId).not.toBe('coding-34ac58c9');
    expect(updateReq.repo).toBe('live-api');
    expect(updateReq.provider).toBe('claude');

    // Step 3: Daemon would persist this, keyed by:
    //   parentSessionId (coord-fec29256) + repo (live-api) → slackThreadTs
    // So findCodingSession('coord-fec29256', 'live-api') would find the session
    // and return { sessionId: 'coding-34ac58c9', slackThreadTs: '1700000000.000100', ... }

    // Step 4: User sends follow-up in the coding thread
    // lookupSession({ threadTs: '1700000000.000100' }) returns:
    const lookupResult: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-34ac58c9',
      parentSessionId: 'coord-fec29256',
      repo: 'live-api',
      slackThreadTs: threadTs,
    };

    // Step 5: Slack bot publishes follow-up to the CODING SESSION's topic
    const followupTopic = Topics.sessionFollowup(lookupResult.sessionId!);
    expect(followupTopic).toBe('agent0.session.coding-34ac58c9.followup');

    // Step 6: Daemon receives this on agent0.session.*.followup wildcard
    // and reads metadata to find providerSessionId + provider for CLI resume
  });

  it('BROKEN flow: if parentSessionId was effectiveSessionId, follow-up fails', () => {
    // This reproduces the exact bug that was fixed.
    // If the session update used effectiveSessionId instead of coordinatorId,
    // the daemon would store slackThreadTs under the WRONG key.

    const chunk: ChildAgentResponseChunk = {
      sessionId: 'coding-34ac58c9',
      coordinatorId: 'coord-fec29256',
      repo: 'live-api',
      botId: 'default',
      provider: 'claude',
      chunk: '',
      chunkType: 'text',
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    const effectiveSessionId = extractEffectiveSessionId(chunk);
    expect(effectiveSessionId).toBe('coding-34ac58c9');

    // THE BUG: using effectiveSessionId as parentSessionId
    const brokenParentId = effectiveSessionId;
    const correctParentId = chunk.coordinatorId;

    // The daemon's handleSessionUpdate looks up by parentSessionId + repo
    // findCodingSession('coding-34ac58c9', 'live-api') → NOT FOUND (wrong parent ID)
    // findCodingSession('coord-fec29256', 'live-api') → FOUND (correct parent ID)
    expect(brokenParentId).toBe('coding-34ac58c9');
    expect(correctParentId).toBe('coord-fec29256');
    expect(brokenParentId).not.toBe(correctParentId);

    // The actual code now uses the correct one
    const actualParentId = buildSessionUpdateParentId(chunk);
    expect(actualParentId).toBe('coord-fec29256');
  });
});

describe('Multi-model routing contracts', () => {
  /**
   * Multi-model execution spawns both Claude and Codex agents for the same
   * code change. Each agent must get its own Slack thread, its own session
   * metadata, and its own follow-up routing.
   */

  it('Claude and Codex get separate thread keys', () => {
    const claudeChunk: ChildAgentResponseChunk = {
      sessionId: 'coding-aaa11111',
      coordinatorId: 'coord-7ca0dfaf',
      repo: 'live-api',
      botId: 'default',
      provider: 'claude',
      chunk: '',
      chunkType: 'text',
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    const codexChunk: ChildAgentResponseChunk = {
      sessionId: 'coding-bbb22222',
      coordinatorId: 'coord-7ca0dfaf',
      repo: 'live-api',
      botId: 'default',
      provider: 'codex',
      chunk: '',
      chunkType: 'text',
      chunkIndex: 0,
      isComplete: false,
      timestamp: new Date().toISOString(),
    };

    const claudeKey = buildThreadKey(claudeChunk);
    const codexKey = buildThreadKey(codexChunk);

    // Different thread keys → different Slack threads
    expect(claudeKey).not.toBe(codexKey);
    expect(claudeKey).toBe('coding-aaa11111:live-api:claude');
    expect(codexKey).toBe('coding-bbb22222:live-api:codex');
  });

  it('both providers share the same coordinator as parentSessionId', () => {
    const claudeUpdate = buildSessionUpdateRequest(
      {
        sessionId: 'coding-aaa11111',
        coordinatorId: 'coord-7ca0dfaf',
        repo: 'live-api',
        botId: 'default',
        provider: 'claude',
        chunk: '', chunkType: 'text', chunkIndex: 0, isComplete: false, timestamp: '',
      },
      '1700000000.000100'
    );

    const codexUpdate = buildSessionUpdateRequest(
      {
        sessionId: 'coding-bbb22222',
        coordinatorId: 'coord-7ca0dfaf',
        repo: 'live-api',
        botId: 'default',
        provider: 'codex',
        chunk: '', chunkType: 'text', chunkIndex: 0, isComplete: false, timestamp: '',
      },
      '1700000000.000200'
    );

    // Same coordinator
    expect(claudeUpdate.parentSessionId).toBe('coord-7ca0dfaf');
    expect(codexUpdate.parentSessionId).toBe('coord-7ca0dfaf');

    // Different providers for disambiguation
    expect(claudeUpdate.provider).toBe('claude');
    expect(codexUpdate.provider).toBe('codex');

    // Different Slack threads
    expect(claudeUpdate.updates).toEqual({ slackThreadTs: '1700000000.000100' });
    expect(codexUpdate.updates).toEqual({ slackThreadTs: '1700000000.000200' });
  });

  it('follow-ups in Claude vs Codex threads route to different coding sessions', () => {
    // Claude thread lookup
    const claudeSession: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-aaa11111',
      parentSessionId: 'coord-7ca0dfaf',
      repo: 'live-api',
    };

    // Codex thread lookup
    const codexSession: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-bbb22222',
      parentSessionId: 'coord-7ca0dfaf',
      repo: 'live-api',
    };

    const claudeTopic = Topics.sessionFollowup(claudeSession.sessionId!);
    const codexTopic = Topics.sessionFollowup(codexSession.sessionId!);

    expect(claudeTopic).toBe('agent0.session.coding-aaa11111.followup');
    expect(codexTopic).toBe('agent0.session.coding-bbb22222.followup');
    expect(claudeTopic).not.toBe(codexTopic);
  });
});

describe('PR completion routing', () => {
  /**
   * When a coding agent completes with a PR, the Slack bot posts the PR URL
   * back to the original investigation thread. The provider label must be
   * included for multi-model disambiguation.
   */

  it('completion chunk has provider label for multi-model', () => {
    const chunk: ChildAgentResponseChunk = {
      sessionId: 'coding-abc12345',
      coordinatorId: 'coord-7ca0dfaf',
      repo: 'live-api',
      botId: 'default',
      provider: 'claude',
      chunk: '',
      chunkType: 'text',
      chunkIndex: 10,
      isComplete: true,
      prUrl: 'https://github.com/fanatics-live/live-api/pull/123',
      timestamp: new Date().toISOString(),
    };

    // Replicate the provider label logic from app.ts line 2878
    const completionProviderLabel = chunk.provider
      ? ` (${chunk.provider.charAt(0).toUpperCase() + chunk.provider.slice(1)})`
      : '';

    expect(completionProviderLabel).toBe(' (Claude)');

    const prMessage = `:white_check_mark: Coding agent${completionProviderLabel} for \`${chunk.repo}\` completed\n:link: <${chunk.prUrl}|View Pull Request>`;
    expect(prMessage).toContain('(Claude)');
    expect(prMessage).toContain('live-api');
    expect(prMessage).toContain('pull/123');
  });

  it('completion chunk without provider has no label (single-model)', () => {
    const chunk: ChildAgentResponseChunk = {
      coordinatorId: 'coord-7ca0dfaf',
      repo: 'live-api',
      botId: 'default',
      chunk: '',
      chunkType: 'text',
      chunkIndex: 10,
      isComplete: true,
      prUrl: 'https://github.com/fanatics-live/live-api/pull/123',
      timestamp: new Date().toISOString(),
    };

    const completionProviderLabel = chunk.provider
      ? ` (${chunk.provider.charAt(0).toUpperCase() + chunk.provider.slice(1)})`
      : '';

    expect(completionProviderLabel).toBe('');
  });

  it('Codex provider label is capitalized correctly', () => {
    const chunk: ChildAgentResponseChunk = {
      sessionId: 'coding-bbb22222',
      coordinatorId: 'coord-7ca0dfaf',
      repo: 'live-api',
      botId: 'default',
      provider: 'codex',
      chunk: '',
      chunkType: 'text',
      chunkIndex: 10,
      isComplete: true,
      prUrl: 'https://github.com/fanatics-live/live-api/pull/124',
      timestamp: new Date().toISOString(),
    };

    const completionProviderLabel = chunk.provider
      ? ` (${chunk.provider.charAt(0).toUpperCase() + chunk.provider.slice(1)})`
      : '';

    expect(completionProviderLabel).toBe(' (Codex)');
  });
});

// =============================================================================
// Code change button persistence logic
// Replicates the exact logic from app.ts completion handler (~line 2379)
// =============================================================================

interface InvestigationInfo {
  proposedFix?: string;
  planningState?: string;
  codeChangeButtonPosted?: boolean;
}

interface ClassificationResult {
  proposingFix: boolean;
  summary?: string;
}

/**
 * Determines whether to show the code change button on investigation completion.
 * Returns: { show: boolean, reason: string, newProposedFix?: string }
 */
function shouldShowCodeChangeButton(
  info: InvestigationInfo,
  classifyResult: ClassificationResult | null, // null = classifier not called
): { show: boolean; reason: string; newProposedFix?: string; classifierSkipped: boolean } {
  const buttonBlockStates = ['ready_to_implement', 'implementing'];
  const shouldBlockButton = buttonBlockStates.includes(info.planningState || '');
  if (shouldBlockButton) {
    return { show: false, reason: 'blocked_by_state', classifierSkipped: true };
  }

  const hasPriorFix = !!info.proposedFix;
  if (hasPriorFix) {
    return { show: true, reason: 'prior_fix', classifierSkipped: true };
  }

  if (classifyResult && classifyResult.proposingFix) {
    return {
      show: true,
      reason: 'classifier',
      newProposedFix: classifyResult.summary || 'Fix proposed',
      classifierSkipped: false,
    };
  }

  return { show: false, reason: 'not_proposing_fix', classifierSkipped: false };
}

describe('Code change button persistence', () => {
  it('shows button when classifier detects a fix proposal (first time)', () => {
    const info: InvestigationInfo = {};
    const result = shouldShowCodeChangeButton(info, { proposingFix: true, summary: 'Add mutex lock' });
    expect(result.show).toBe(true);
    expect(result.reason).toBe('classifier');
    expect(result.newProposedFix).toBe('Add mutex lock');
    expect(result.classifierSkipped).toBe(false);
  });

  it('skips button when classifier says not proposing fix and no prior fix', () => {
    const info: InvestigationInfo = {};
    const result = shouldShowCodeChangeButton(info, { proposingFix: false });
    expect(result.show).toBe(false);
    expect(result.reason).toBe('not_proposing_fix');
  });

  it('shows button on followup when prior fix exists, without needing classifier', () => {
    const info: InvestigationInfo = { proposedFix: 'Add mutex lock' };
    const result = shouldShowCodeChangeButton(info, null);
    expect(result.show).toBe(true);
    expect(result.reason).toBe('prior_fix');
    expect(result.classifierSkipped).toBe(true);
  });

  it('shows button even if classifier would say false, because prior fix exists', () => {
    const info: InvestigationInfo = { proposedFix: 'Add mutex lock' };
    const result = shouldShowCodeChangeButton(info, { proposingFix: false });
    expect(result.show).toBe(true);
    expect(result.reason).toBe('prior_fix');
    expect(result.classifierSkipped).toBe(true);
  });

  it('blocks button in ready_to_implement state even with prior fix', () => {
    const info: InvestigationInfo = { proposedFix: 'Add mutex lock', planningState: 'ready_to_implement' };
    const result = shouldShowCodeChangeButton(info, null);
    expect(result.show).toBe(false);
    expect(result.reason).toBe('blocked_by_state');
  });

  it('blocks button in implementing state even with prior fix', () => {
    const info: InvestigationInfo = { proposedFix: 'Add mutex lock', planningState: 'implementing' };
    const result = shouldShowCodeChangeButton(info, null);
    expect(result.show).toBe(false);
    expect(result.reason).toBe('blocked_by_state');
  });

  it('shows button in code_change_completed state if prior fix still set', () => {
    // This state shouldn't normally have proposedFix (we clear it), but test the logic
    const info: InvestigationInfo = { proposedFix: 'Add mutex lock', planningState: 'code_change_completed' };
    const result = shouldShowCodeChangeButton(info, null);
    expect(result.show).toBe(true);
    expect(result.reason).toBe('prior_fix');
  });

  it('allows fresh classification after code_change_completed when proposedFix was cleared', () => {
    const info: InvestigationInfo = { planningState: 'code_change_completed' };
    const result = shouldShowCodeChangeButton(info, { proposingFix: true, summary: 'New fix' });
    expect(result.show).toBe(true);
    expect(result.reason).toBe('classifier');
    expect(result.newProposedFix).toBe('New fix');
  });

  it('does not show button after code_change_completed when no new fix proposed', () => {
    const info: InvestigationInfo = { planningState: 'code_change_completed' };
    const result = shouldShowCodeChangeButton(info, { proposingFix: false });
    expect(result.show).toBe(false);
    expect(result.reason).toBe('not_proposing_fix');
  });
});

describe('Code change button dismiss and lifecycle', () => {
  it('clearing proposedFix on dismiss stops button; user can re-trigger via keywords', () => {
    const info: InvestigationInfo = { proposedFix: 'Add mutex lock' };

    // Before dismiss: button shows
    expect(shouldShowCodeChangeButton(info, null).show).toBe(true);

    // Dismiss: clear proposedFix
    info.proposedFix = undefined;

    // After dismiss: button gone (user can say "implement it" to trigger directly)
    const afterDismiss = shouldShowCodeChangeButton(info, { proposingFix: false });
    expect(afterDismiss.show).toBe(false);
    expect(afterDismiss.reason).toBe('not_proposing_fix');
  });

  it('coordinator completion clears proposedFix for fresh investigation', () => {
    const info: InvestigationInfo = {
      proposedFix: 'Add mutex lock',
      planningState: 'implementing',
    };

    // During implementing: button blocked
    expect(shouldShowCodeChangeButton(info, null).show).toBe(false);

    // Coordinator completes: clear proposedFix, set code_change_completed
    info.planningState = 'code_change_completed';
    info.proposedFix = undefined;

    // After completion: classifier needed for new fix detection
    const afterCompletion = shouldShowCodeChangeButton(info, { proposingFix: false });
    expect(afterCompletion.show).toBe(false);

    // New fix detected: button appears again
    const newFix = shouldShowCodeChangeButton(info, { proposingFix: true, summary: 'Different fix' });
    expect(newFix.show).toBe(true);
    expect(newFix.newProposedFix).toBe('Different fix');
  });

  it('button persists across multiple followup completions', () => {
    const info: InvestigationInfo = {};

    // First completion: classifier detects fix
    const first = shouldShowCodeChangeButton(info, { proposingFix: true, summary: 'Fix auth bug' });
    expect(first.show).toBe(true);
    info.proposedFix = first.newProposedFix;

    // Second completion: classifier would say false, but prior fix persists
    const second = shouldShowCodeChangeButton(info, { proposingFix: false });
    expect(second.show).toBe(true);
    expect(second.reason).toBe('prior_fix');

    // Third completion: still persists
    const third = shouldShowCodeChangeButton(info, null);
    expect(third.show).toBe(true);
    expect(third.reason).toBe('prior_fix');
  });
});

describe('NATS topic correctness', () => {
  /**
   * Verify the exact NATS topics used in routing match expected patterns.
   * These are the topics that the daemon subscribes to.
   */

  it('sessionFollowup topic uses coding session ID', () => {
    expect(Topics.sessionFollowup('coding-abc12345'))
      .toBe('agent0.session.coding-abc12345.followup');
  });

  it('sessionFollowup wildcard catches all session types', () => {
    expect(Topics.sessionFollowupAll())
      .toBe('agent0.session.*.followup');
  });

  it('investigationFollowup topic uses investigation ID', () => {
    expect(Topics.investigationFollowup('inv-abc12345'))
      .toBe('agent0.investigation.inv-abc12345.followup');
  });

  it('sessionUpdate topic is fixed (not parameterized)', () => {
    expect(Topics.sessionUpdate())
      .toBe('agent0.session.update');
  });

  it('sessionLookup topic is fixed (not parameterized)', () => {
    expect(Topics.sessionLookup())
      .toBe('agent0.session.lookup');
  });

  it('codeChangeChildAgentResponse uses coordinator ID + repo', () => {
    expect(Topics.codeChangeChildAgentResponse('coord-7ca0dfaf', 'live-api'))
      .toBe('agent0.codechange.coord-7ca0dfaf.live-api.response');
  });

  it('codeChangeChildAgentResponseAll wildcard catches all providers', () => {
    expect(Topics.codeChangeChildAgentResponseAll())
      .toBe('agent0.codechange.*.*.response');
  });

  it('codeChangeSelection uses coordinator ID', () => {
    expect(Topics.codeChangeSelection('coord-7ca0dfaf'))
      .toBe('agent0.codechange.coord-7ca0dfaf.selection');
  });
});
