/**
 * Session Handlers
 *
 * Extracted handler functions for session lookup and update.
 * These are separated from the daemon class to make them directly testable.
 */

import {
  findSession,
  findSessionByThread,
  findCodingSession,
  updateSessionMetadata,
  type SessionLookupResult,
} from './session-lookup';
import type {
  InvestigationMetadata,
  CodingSessionMetadata,
  CoordinatorMetadata,
  SessionLookupRequest,
  SessionLookupResponse,
  SessionUpdateRequest,
  SessionUpdateResponse,
} from '../nats/types';

/**
 * Handle session lookup request from Slack bot
 * Looks up session by threadTs, sessionId, or parentSessionId+repo
 */
export async function handleSessionLookup(
  request: SessionLookupRequest
): Promise<SessionLookupResponse> {
  try {
    let result: SessionLookupResult | undefined;

    // Priority: threadTs > sessionId > parentSessionId+repo
    if (request.threadTs) {
      result = await findSessionByThread(request.threadTs);
    } else if (request.sessionId) {
      result = await findSession(request.sessionId);
    } else if (request.parentSessionId && request.repo) {
      result = await findCodingSession(request.parentSessionId, request.repo);
    }

    if (!result) {
      return { found: false };
    }

    const metadata = result.metadata;

    // Build response based on session type
    if (metadata.type === 'investigation') {
      const inv = metadata as InvestigationMetadata;
      return {
        found: true,
        type: 'investigation',
        sessionId: inv.sessionId,
        slackThreadTs: inv.slackThreadTs,
        slackChannel: inv.slackChannel,
        planningState: inv.planningState,
        worktreePath: result.worktreePath,
      };
    } else if (metadata.type === 'coordinator') {
      const coord = metadata as CoordinatorMetadata;
      return {
        found: true,
        type: 'coordinator',
        sessionId: coord.sessionId,
        parentSessionId: coord.parentSessionId,
        slackThreadTs: coord.slackThreadTs,
        slackChannel: coord.slackChannel,
        worktreePath: result.worktreePath,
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
        slackChannel: coding.slackChannel,
        worktreePath: result.worktreePath,
        // Include fields needed to reconstruct after restart
        originalChannel: coding.originalChannel,
        originalThreadTs: coding.originalThreadTs,
        linkPosted: coding.linkPosted,
      };
    }

    return { found: false, error: `Unknown session type: ${(metadata as any).type}` };
  } catch (error) {
    console.error('[SessionHandler] Session lookup error:', error);
    return { found: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/**
 * Handle session update request from Slack bot
 * Updates the .agent0.json metadata file for a session
 */
export async function handleSessionUpdate(
  request: SessionUpdateRequest
): Promise<SessionUpdateResponse> {
  try {
    let session: SessionLookupResult | undefined;

    // Support lookup by sessionId OR parentSessionId+repo (for coding sessions)
    if (request.sessionId) {
      session = await findSession(request.sessionId);
    } else if (request.parentSessionId && request.repo) {
      session = await findCodingSession(request.parentSessionId, request.repo, request.provider);
    }

    if (!session) {
      const identifier = request.sessionId || `${request.parentSessionId}/${request.repo}`;
      return { success: false, error: `Session ${identifier} not found` };
    }

    await updateSessionMetadata(session.worktreePath, request.updates);
    return { success: true };
  } catch (error) {
    console.error('[SessionHandler] Session update error:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}
