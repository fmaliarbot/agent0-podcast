import { describe, it, expect } from 'vitest';
import {
  reconstructInvestigationInfo,
  extractShortId,
  isCodingSession,
  isInvestigationSession,
  buildChildAgentThreadFromLookup,
} from '../slack/session-recovery';
import type { SessionLookupResponse } from '../nats/types';
import { generateInvestigationSessionId } from '../nats/types';

/**
 * Tests for session-recovery.ts
 *
 * These test the Slack bot's session reconstruction logic
 * that's used when recovering from a restart.
 */

describe('extractShortId', () => {
  it('extracts shortId from inv-prefixed session ID', () => {
    const sessionId = 'inv-abc12345-6789-0def-ghij-klmnopqrstuv';
    const shortId = extractShortId(sessionId);
    expect(shortId).toBe('abc12345');
  });

  it('extracts shortId from plain UUID', () => {
    const sessionId = 'abc12345-6789-0def-ghij-klmnopqrstuv';
    const shortId = extractShortId(sessionId);
    expect(shortId).toBe('abc12345');
  });

  it('extracts shortId from real generated session ID', () => {
    const sessionId = generateInvestigationSessionId();
    const shortId = extractShortId(sessionId);
    // Should be 8 characters from the UUID portion
    expect(shortId.length).toBe(8);
    // Should not include 'inv-' prefix
    expect(shortId.startsWith('inv-')).toBe(false);
  });
});

describe('reconstructInvestigationInfo', () => {
  it('reconstructs investigation info from valid response', () => {
    const sessionId = generateInvestigationSessionId();
    const response: SessionLookupResponse = {
      found: true,
      type: 'investigation',
      sessionId,
      slackThreadTs: '1706600000.123456',
      slackChannel: 'CTEST123',
      planningState: 'investigating',
    };

    const info = reconstructInvestigationInfo(response, sessionId);

    expect(info).toBeDefined();
    expect(info!.threadTs).toBe('1706600000.123456');
    expect(info!.channel).toBe('CTEST123');
    expect(info!.shortId).toBe(extractShortId(sessionId));
    expect(info!.planningState).toBe('investigating');
    expect(info!.createdAt).toBeDefined(); // Approximate timestamp
  });

  it('reconstructs coordinator session info', () => {
    const sessionId = generateInvestigationSessionId();
    const parentSessionId = 'inv-12345678';
    const response: SessionLookupResponse = {
      found: true,
      type: 'coordinator',
      sessionId,
      slackThreadTs: '1706600000.coord',
      slackChannel: 'CCOORD',
      parentSessionId,
    };

    const info = reconstructInvestigationInfo(response, sessionId);

    expect(info).toBeDefined();
    expect(info!.threadTs).toBe('1706600000.coord');
    expect(info!.channel).toBe('CCOORD');
    expect(info!.coordinatorId).toBe(parentSessionId);
  });

  it('returns undefined for not-found response', () => {
    const response: SessionLookupResponse = {
      found: false,
    };

    const info = reconstructInvestigationInfo(response, 'inv-12345678');

    expect(info).toBeUndefined();
  });

  it('returns undefined for coding session', () => {
    const sessionId = generateInvestigationSessionId();
    const parentSessionId = 'coord-12345678';
    const response: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId,
      parentSessionId,
      repo: 'live-api',
      slackThreadTs: '1706600000.coding',
    };

    const info = reconstructInvestigationInfo(response, sessionId);

    expect(info).toBeUndefined();
  });

  it('returns undefined when missing slackThreadTs', () => {
    const sessionId = generateInvestigationSessionId();
    const response: SessionLookupResponse = {
      found: true,
      type: 'investigation',
      sessionId,
      slackChannel: 'CTEST123',
      // Missing slackThreadTs
    };

    const info = reconstructInvestigationInfo(response, sessionId);

    expect(info).toBeUndefined();
  });

  it('returns undefined when missing slackChannel', () => {
    const sessionId = generateInvestigationSessionId();
    const response: SessionLookupResponse = {
      found: true,
      type: 'investigation',
      sessionId,
      slackThreadTs: '1706600000.123456',
      // Missing slackChannel
    };

    const info = reconstructInvestigationInfo(response, sessionId);

    expect(info).toBeUndefined();
  });

  it('preserves planningState in reconstruction', () => {
    const sessionId = generateInvestigationSessionId();
    const states = [
      'investigating',
      'planning_discussion',
      'ready_to_implement',
      'implementing',
      'code_change_completed',
      'aborted',
    ] as const;

    for (const state of states) {
      const response: SessionLookupResponse = {
        found: true,
        type: 'investigation',
        sessionId,
        slackThreadTs: '1706600000.123456',
        slackChannel: 'CTEST123',
        planningState: state,
      };

      const info = reconstructInvestigationInfo(response, sessionId);
      expect(info!.planningState).toBe(state);
    }
  });
});

describe('isCodingSession', () => {
  it('returns true for coding type', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-abc12345',
      parentSessionId: 'coord-12345678',
      repo: 'live-api',
      slackThreadTs: '1706600000.coding',
    };

    expect(isCodingSession(response)).toBe(true);
  });

  it('returns false for investigation type', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'investigation',
      sessionId: 'inv-12345678',
      slackThreadTs: '1706600000.123456',
      slackChannel: 'CTEST123',
    };

    expect(isCodingSession(response)).toBe(false);
  });

  it('returns false for coordinator type', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'coordinator',
      sessionId: 'coord-12345678',
      slackThreadTs: '1706600000.coord',
      slackChannel: 'CCOORD',
    };

    expect(isCodingSession(response)).toBe(false);
  });

  it('returns false for not-found response', () => {
    const response: SessionLookupResponse = {
      found: false,
    };

    expect(isCodingSession(response)).toBe(false);
  });
});

describe('isInvestigationSession', () => {
  it('returns true for investigation type', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'investigation',
      sessionId: 'inv-12345678',
      slackThreadTs: '1706600000.123456',
      slackChannel: 'CTEST123',
    };

    expect(isInvestigationSession(response)).toBe(true);
  });

  it('returns true for coordinator type', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'coordinator',
      sessionId: 'inv-12345678',
      slackThreadTs: '1706600000.coord',
      slackChannel: 'CCOORD',
    };

    expect(isInvestigationSession(response)).toBe(true);
  });

  it('returns false for coding type', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-abc12345',
      parentSessionId: 'coord-12345678',
      repo: 'live-api',
      slackThreadTs: '1706600000.coding',
    };

    expect(isInvestigationSession(response)).toBe(false);
  });

  it('returns false for not-found response', () => {
    const response: SessionLookupResponse = {
      found: false,
    };

    expect(isInvestigationSession(response)).toBe(false);
  });
});

describe('Slack bot restart recovery simulation', () => {
  /**
   * This test simulates the full restart recovery flow:
   * 1. Bot has session in memory
   * 2. Bot restarts (memory cleared)
   * 3. User sends followup message
   * 4. Bot queries daemon via NATS
   * 5. Bot reconstructs session from response
   */
  it('recovers session state after restart', () => {
    const sessionId = generateInvestigationSessionId();
    const shortId = extractShortId(sessionId);
    const slackThreadTs = '1706600000.restart';
    const slackChannel = 'CRESTART';

    // Simulate what the daemon would return
    const daemonResponse: SessionLookupResponse = {
      found: true,
      type: 'investigation',
      sessionId,
      slackThreadTs,
      slackChannel,
      planningState: 'planning_discussion',
    };

    // Slack bot reconstructs the session
    const reconstructed = reconstructInvestigationInfo(daemonResponse, sessionId);

    // Verify reconstruction succeeded
    expect(reconstructed).toBeDefined();
    expect(reconstructed!.threadTs).toBe(slackThreadTs);
    expect(reconstructed!.channel).toBe(slackChannel);
    expect(reconstructed!.shortId).toBe(shortId);
    expect(reconstructed!.planningState).toBe('planning_discussion');

    // Verify transient fields are NOT present (they're lost on restart, which is OK)
    expect(reconstructed!.statusMessageTs).toBeUndefined();
    expect(reconstructed!.progressMessageTs).toBeUndefined();
    expect(reconstructed!.textBuffer).toBeUndefined();
    expect(reconstructed!.lastTextChunk).toBeUndefined();
  });

  it('recovers coordinator session with parentSessionId', () => {
    const sessionId = generateInvestigationSessionId();
    const parentSessionId = 'inv-12345678';

    const daemonResponse: SessionLookupResponse = {
      found: true,
      type: 'coordinator',
      sessionId,
      slackThreadTs: '1706600000.coord',
      slackChannel: 'CCOORD',
      parentSessionId,
    };

    const reconstructed = reconstructInvestigationInfo(daemonResponse, sessionId);

    expect(reconstructed).toBeDefined();
    expect(reconstructed!.coordinatorId).toBe(parentSessionId);
  });

  it('identifies coding sessions for special handling', () => {
    const sessionId = generateInvestigationSessionId();
    const parentSessionId = 'coord-12345678';

    const daemonResponse: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId,
      parentSessionId,
      repo: 'live-api',
      slackThreadTs: '1706600000.coding',
    };

    // Coding sessions are NOT reconstructed as InvestigationInfo
    expect(isCodingSession(daemonResponse)).toBe(true);
    expect(isInvestigationSession(daemonResponse)).toBe(false);
    expect(reconstructInvestigationInfo(daemonResponse, sessionId)).toBeUndefined();
  });
});

describe('buildChildAgentThreadFromLookup (thread mapping recovery after restart)', () => {
  /**
   * After Slack bot restart, childAgentThreads is empty. When a ChildAgentResponseChunk
   * arrives, the bot calls lookupSession({ sessionId: chunk.sessionId }). This builds
   * thread info from the response so chunks can be routed to the correct Slack thread.
   */

  it('builds thread info from valid coding session response', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-41981cf4',
      parentSessionId: 'coord-04a90f3c',
      repo: 'live-api',
      slackChannel: 'CCODING',
      slackThreadTs: '1706600000.coding',
      originalChannel: 'CINV',
      originalThreadTs: '1706600000.inv',
      linkPosted: true,
    };

    const thread = buildChildAgentThreadFromLookup(response, 'coding-41981cf4', 'live-api');

    expect(thread).toBeDefined();
    expect(thread!.coordinatorId).toBe('coding-41981cf4');
    expect(thread!.repo).toBe('live-api');
    expect(thread!.codingChannelThreadTs).toBe('1706600000.coding');
    expect(thread!.originalChannel).toBe('CINV');
    expect(thread!.originalThreadTs).toBe('1706600000.inv');
    expect(thread!.linkPosted).toBe(true);
  });

  it('uses slackChannel/slackThreadTs as fallback when originalChannel/originalThreadTs missing', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-abc',
      parentSessionId: 'coord-xyz',
      repo: 'live-api',
      slackChannel: 'CCODING',
      slackThreadTs: '1706600000.thread',
      // no originalChannel, originalThreadTs, linkPosted
    };

    const thread = buildChildAgentThreadFromLookup(response, 'coding-abc', 'live-api');

    expect(thread).toBeDefined();
    expect(thread!.originalChannel).toBe('CCODING');
    expect(thread!.originalThreadTs).toBe('1706600000.thread');
    expect(thread!.linkPosted).toBe(true);
  });

  it('returns undefined when response is not found', () => {
    const response: SessionLookupResponse = { found: false };
    expect(buildChildAgentThreadFromLookup(response, 'coding-abc', 'live-api')).toBeUndefined();
  });

  it('returns undefined when response is investigation type', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'investigation',
      sessionId: 'inv-123',
      slackChannel: 'C1',
      slackThreadTs: '123.456',
    };
    expect(buildChildAgentThreadFromLookup(response, 'inv-123', 'live-api')).toBeUndefined();
  });

  it('returns undefined when slackChannel missing', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-abc',
      repo: 'live-api',
      slackThreadTs: '1706600000.coding',
      // slackChannel missing
    };
    expect(buildChildAgentThreadFromLookup(response, 'coding-abc', 'live-api')).toBeUndefined();
  });

  it('returns undefined when slackThreadTs missing', () => {
    const response: SessionLookupResponse = {
      found: true,
      type: 'coding',
      sessionId: 'coding-abc',
      repo: 'live-api',
      slackChannel: 'CCODING',
      // slackThreadTs missing
    };
    expect(buildChildAgentThreadFromLookup(response, 'coding-abc', 'live-api')).toBeUndefined();
  });
});
