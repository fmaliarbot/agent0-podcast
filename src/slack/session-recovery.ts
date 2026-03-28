/**
 * Session Recovery
 *
 * Functions for recovering session state after Slack bot restart.
 * Extracted for testability.
 */

import type { SessionLookupResponse } from '../nats/types';

/**
 * In-memory investigation state tracked by Slack bot.
 * Persistent fields are cached from daemon metadata.
 * Transient fields are UI-only and lost on restart (which is OK).
 */
export interface InvestigationInfo {
  threadTs: string;
  channel: string;
  shortId: string;
  createdAt: string;
  completedAt?: string;
  // Cached from daemon metadata (for quick lookups)
  app?: string;
  prompt?: string;
  result?: string;
  planningState?: 'investigating' | 'planning_discussion' | 'ready_to_implement' | 'implementing' | 'code_change_completed' | 'comparison_shown' | 'aborted';
  coordinatorId?: string;
  proposedFix?: string;
  // Transient UI state (not persisted anywhere)
  statusMessageTs?: string;
  originalMessageTs?: string;
  lastStatus?: string;
  progressMessageTs?: string;
  textBuffer?: string;
  lastTextChunk?: string;
  lastProgressUpdate?: number;
  pendingFixButton?: boolean;
  codeChangeButtonPosted?: boolean;
  isPlanCreation?: boolean;
  isFollowup?: boolean;  // True if this is a followup to a completed investigation
  isScheduledTask?: boolean;
  scheduledTaskName?: string;
  scheduledTaskResultDisplay?: 'root' | 'thread';
  lastSentMessageTs?: string;  // Timestamp of the last message sent to Claude (for thread context deduplication)
}

/**
 * Reconstruct InvestigationInfo from daemon lookup response.
 * Used after Slack bot restart to recover session state.
 *
 * @param response - SessionLookupResponse from daemon
 * @param sessionId - The session ID (used for shortId extraction)
 * @returns InvestigationInfo or undefined if response is invalid
 */
export function reconstructInvestigationInfo(
  response: SessionLookupResponse,
  sessionId: string
): InvestigationInfo | undefined {
  // Validate required fields
  if (!response.found || !response.slackThreadTs || !response.slackChannel) {
    return undefined;
  }

  // Only reconstruct for investigation and coordinator types
  if (response.type !== 'investigation' && response.type !== 'coordinator') {
    return undefined;
  }

  return {
    threadTs: response.slackThreadTs,
    channel: response.slackChannel,
    shortId: extractShortId(sessionId),
    createdAt: new Date().toISOString(), // Approximate - not stored in daemon
    planningState: response.planningState as InvestigationInfo['planningState'],
    coordinatorId: response.parentSessionId,  // Map parentSessionId to legacy coordinatorId field
  };
}

/**
 * Extract short ID from session ID.
 * Session IDs are formatted as inv-{8-char-uuid} or just {uuid}.
 */
export function extractShortId(sessionId: string): string {
  if (sessionId.startsWith('inv-')) {
    return sessionId.substring(4, 12);
  }
  return sessionId.substring(0, 8);
}

/**
 * Check if a session lookup response represents a coding session.
 * Coding sessions are handled differently - messages are forwarded to daemon.
 */
export function isCodingSession(response: SessionLookupResponse): boolean {
  return response.found && response.type === 'coding';
}

/**
 * Check if a session lookup response represents an investigation or coordinator.
 * These types use the local InvestigationInfo cache for UI state.
 */
export function isInvestigationSession(response: SessionLookupResponse): boolean {
  return response.found && (response.type === 'investigation' || response.type === 'coordinator');
}

/**
 * Thread info for a child (coding) agent used when posting to Slack.
 * Matches the shape used in app.ts ChildAgentThread.
 */
export interface RecoveredChildAgentThread {
  coordinatorId: string;
  repo: string;
  codingChannelThreadTs: string;
  originalChannel: string;
  originalThreadTs: string;
  linkPosted: boolean;
}

/**
 * Build ChildAgentThread from daemon session lookup (coding session).
 * Used after Slack bot restart to recover thread mapping so response chunks
 * can be routed to the correct Slack thread.
 *
 * @param response - SessionLookupResponse from lookupSession({ sessionId: chunk.sessionId })
 * @param coordinatorId - effectiveSessionId (chunk.sessionId or chunk.coordinatorId)
 * @param repo - chunk.repo
 * @returns RecoveredChildAgentThread or undefined if response is not a valid coding session
 */
export function buildChildAgentThreadFromLookup(
  response: SessionLookupResponse,
  coordinatorId: string,
  repo: string
): RecoveredChildAgentThread | undefined {
  if (!response.found || response.type !== 'coding' || !response.slackChannel || !response.slackThreadTs) {
    return undefined;
  }
  return {
    coordinatorId,
    repo,
    codingChannelThreadTs: response.slackThreadTs,
    originalChannel: response.originalChannel ?? response.slackChannel,
    originalThreadTs: response.originalThreadTs ?? response.slackThreadTs,
    linkPosted: response.linkPosted ?? true,
  };
}
