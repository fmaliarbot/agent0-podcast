/**
 * Session Lookup
 *
 * Finds sessions by scanning session directories and reading .agent0.json metadata files.
 * The filesystem is the source of truth - no centralized JSON state file needed.
 *
 * Session Types:
 * - investigation: investigation-{shortId} - read-only exploration
 * - coordinator: plans-{shortId} - plan creation, operates in same thread as investigation
 * - coding: {repo}-coding-{shortId} - actual code changes in #agent0-coding
 */

import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import type {
  InvestigationMetadata,
  CoordinatorMetadata,
  CodingSessionMetadata,
  WorktreeMetadata,
} from '../nats/types';

// Default sessions directory
// Note: WORKTREE_BASE_PATH is /repos, sessions are in /repos/sessions
const DEFAULT_SESSIONS_DIR = '/repos/sessions';

export function getSessionsDir(): string {
  const basePath = process.env.WORKTREE_BASE_PATH || '/repos';
  return path.join(basePath, 'sessions');
}



/**
 * Result of a session lookup
 */
export interface SessionLookupResult {
  worktreePath: string;
  metadata: WorktreeMetadata;
}

/**
 * Extract the short ID from various session ID formats
 * - "abc12345" -> "abc12345"
 * - "coord-abc12345" -> "abc12345"
 * - "coding-def67890" -> "def67890"
 */
function extractShortId(sessionId: string): string {
  if (sessionId.startsWith('coord-')) {
    return sessionId.substring(6, 14);
  }
  if (sessionId.startsWith('coding-')) {
    return sessionId.substring(7, 15);
  }
  // Plain 8-char ID or longer UUID
  return sessionId.substring(0, 8);
}

/**
 * Find a session by session ID
 * Scans worktree directories for one containing the session ID
 *
 * Folder patterns:
 * - investigation-{shortId} for investigations
 * - plans-{shortId} for coordinators
 * - {repo}-coding-{shortId} for coding sessions
 *
 * @param sessionId - Full ID (e.g., "coord-abc12345", "coding-def67890") or short 8-char ID
 * @returns SessionLookupResult or undefined if not found
 */
export async function findSession(sessionId: string): Promise<SessionLookupResult | undefined> {
  const worktreesDir = getSessionsDir();
  const shortId = extractShortId(sessionId);

  try {
    const entries = await fs.readdir(worktreesDir);

    // Find directories that might contain the session
    // New patterns:
    // - investigation-{shortId} for investigations
    // - plans-{shortId} for coordinators (coord-{shortId} sessionId)
    // - {repo}-coding-{shortId} for coding sessions (coding-{shortId} sessionId)
    const potentialMatches = entries.filter(
      (dir) =>
        dir === `investigation-${shortId}` ||  // Investigation metadata directories
        dir === `plans-${shortId}` ||          // Coordinator worktrees in plans repo
        dir.endsWith(`-coding-${shortId}`)     // Coding session worktrees
    );

    // Check each potential match and verify the sessionId in metadata
    // First pass: look for exact sessionId match
    for (const match of potentialMatches) {
      const worktreePath = path.join(worktreesDir, match);
      const metadataPath = path.join(worktreePath, '.agent0.json');

      try {
        await fs.access(metadataPath);
        const content = await fs.readFile(metadataPath, 'utf-8');
        const metadata = JSON.parse(content) as WorktreeMetadata;

        const metaSessionId = (metadata as any).sessionId;

        // Prioritize exact sessionId match
        if (metaSessionId === sessionId) {
          return { worktreePath, metadata };
        }
      } catch {
        // Skip if no metadata file or can't parse
      }
    }

    // Second pass: look for shortId match (fallback for plain 8-char IDs)
    for (const match of potentialMatches) {
      const worktreePath = path.join(worktreesDir, match);
      const metadataPath = path.join(worktreePath, '.agent0.json');

      try {
        await fs.access(metadataPath);
        const content = await fs.readFile(metadataPath, 'utf-8');
        const metadata = JSON.parse(content) as WorktreeMetadata;

        const metaSessionId = (metadata as any).sessionId;
        const metaShortId = extractShortId(metaSessionId || '');

        // Match by shortId only for plain 8-char IDs
        if (metaShortId === shortId) {
          return { worktreePath, metadata };
        }
      } catch {
        // Skip if no metadata file or can't parse
      }
    }

    // Fallback: scan ALL directories for exact sessionId match in metadata
    // This handles cases where directory naming doesn't match sessionId
    for (const dir of entries) {
      const worktreePath = path.join(worktreesDir, dir);
      const metadataPath = path.join(worktreePath, '.agent0.json');

      try {
        await fs.access(metadataPath);
        const content = await fs.readFile(metadataPath, 'utf-8');
        const metadata = JSON.parse(content) as WorktreeMetadata;

        const metaSessionId = (metadata as any).sessionId;
        if (metaSessionId === sessionId) {
          return { worktreePath, metadata };
        }
      } catch {
        // Skip if no metadata file or can't parse
      }
    }

    return undefined;
  } catch (error) {
    console.error(`[SessionLookup] Error finding session ${sessionId}:`, error);
    return undefined;
  }
}

/**
 * Find all coding sessions for a coordinator
 *
 * @param coordinatorId - Coordinator's session ID (e.g., "coord-abc12345")
 * @returns Array of SessionLookupResult for each coding session
 */
export async function findCodingSessions(
  coordinatorId: string
): Promise<SessionLookupResult[]> {
  const worktreesDir = getSessionsDir();
  const results: SessionLookupResult[] = [];

  try {
    const entries = await fs.readdir(worktreesDir);

    for (const dir of entries) {
      // Match coding session pattern: {repo}-coding-{shortId}
      if (dir.includes('-coding-')) {
        const worktreePath = path.join(worktreesDir, dir);
        const metadataPath = path.join(worktreePath, '.agent0.json');

        try {
          await fs.access(metadataPath);
          const content = await fs.readFile(metadataPath, 'utf-8');
          const metadata = JSON.parse(content) as WorktreeMetadata;

          // Only include if it's a coding session with matching parentSessionId
          if (
            metadata.type === 'coding' &&
            (metadata as CodingSessionMetadata).parentSessionId === coordinatorId
          ) {
            results.push({ worktreePath, metadata });
          }
        } catch {
          // Skip if no metadata file
        }
      }
    }
  } catch (error) {
    console.error(`[SessionLookup] Error finding coding sessions:`, error);
  }

  return results;
}



/**
 * Find the active coordinator for an investigation session
 *
 * @param investigationSessionId - Investigation's session ID
 * @returns SessionLookupResult or undefined if no active coordinator
 */
export async function findActiveCoordinator(
  investigationSessionId: string
): Promise<SessionLookupResult | undefined> {
  // First, find the investigation to get its activeCoordinatorId
  const investigation = await findSession(investigationSessionId);
  if (!investigation || investigation.metadata.type !== 'investigation') {
    return undefined;
  }

  const invMetadata = investigation.metadata as InvestigationMetadata;
  if (!invMetadata.activeCoordinatorId) {
    return undefined;
  }

  // Now find the active coordinator
  return findSession(invMetadata.activeCoordinatorId);
}

/**
 * Find a session by Slack thread timestamp
 * Scans metadata files to find one matching the thread
 *
 * Routing logic:
 * - For investigation/coordinator threads (#engineering):
 *   - If investigation has activeCoordinatorId, route to coordinator
 *   - Otherwise, route to investigation
 * - For coding threads (#agent0-coding):
 *   - Route to the matching coding session
 *
 * @param threadTs - Slack thread timestamp
 * @param options - Optional flags to control routing behavior
 * @returns SessionLookupResult or undefined if not found
 */
export async function findSessionByThread(
  threadTs: string,
  options?: { skipActiveCoordinatorCheck?: boolean }
): Promise<SessionLookupResult | undefined> {
  const worktreesDir = getSessionsDir();

  // Collect all matching sessions, then prioritize
  const matches: SessionLookupResult[] = [];

  try {
    const entries = await fs.readdir(worktreesDir);

    for (const dir of entries) {
      const worktreePath = path.join(worktreesDir, dir);
      const metadataPath = path.join(worktreePath, '.agent0.json');

      try {
        await fs.access(metadataPath);
        const content = await fs.readFile(metadataPath, 'utf-8');
        const metadata = JSON.parse(content) as WorktreeMetadata;

        // Check slackThreadTs for all session types
        if ((metadata as any).slackThreadTs === threadTs) {
          matches.push({ worktreePath, metadata });
        }
      } catch {
        // Skip if no metadata file or can't parse
      }
    }
  } catch (error) {
    console.error(`[SessionLookup] Error finding session by thread:`, error);
  }

  if (matches.length === 0) {
    return undefined;
  }

  // Prioritize: investigation > coordinator > coding
  // For investigation threads: prefer investigation (will check for active coordinator)
  // For coding threads: only coding sessions match, so it's returned
  const priority: Record<string, number> = {
    investigation: 3,
    coordinator: 2,
    coding: 1,
  };

  matches.sort((a, b) => {
    const prioA = priority[a.metadata.type] || 0;
    const prioB = priority[b.metadata.type] || 0;
    return prioB - prioA; // Higher priority first
  });

  const topMatch = matches[0];

  // If top match is an investigation and has an active coordinator, route there instead
  if (
    !options?.skipActiveCoordinatorCheck &&
    topMatch.metadata.type === 'investigation'
  ) {
    const invMetadata = topMatch.metadata as InvestigationMetadata;
    if (invMetadata.activeCoordinatorId) {
      const activeCoord = await findSession(invMetadata.activeCoordinatorId);
      if (activeCoord) {
        return activeCoord;
      }
    }
  }

  return topMatch;
}

/**
 * Update session metadata in the worktree
 *
 * @param worktreePath - Path to the worktree
 * @param updates - Partial metadata to merge
 */
export async function updateSessionMetadata(
  worktreePath: string,
  updates: Partial<WorktreeMetadata>
): Promise<void> {
  const metadataPath = path.join(worktreePath, '.agent0.json');

  try {
    // Read existing metadata
    const content = await fs.readFile(metadataPath, 'utf-8');
    const existing = JSON.parse(content);

    // Merge updates
    const updated = {
      ...existing,
      ...updates,
      lastUsedAt: new Date().toISOString(),
    };

    // Write back
    await fs.writeFile(metadataPath, JSON.stringify(updated, null, 2));
  } catch (error) {
    console.error(`[SessionLookup] Error updating metadata:`, error);
    throw error;
  }
}

/**
 * Get all sessions of a specific type
 *
 * @param type - Type of sessions to find ('investigation', 'coordinator', 'coding')
 * @returns Array of SessionLookupResult
 */
export async function findAllSessions(
  type?: 'investigation' | 'coordinator' | 'coding'
): Promise<SessionLookupResult[]> {
  const worktreesDir = getSessionsDir();
  const results: SessionLookupResult[] = [];

  try {
    const entries = await fs.readdir(worktreesDir);

    for (const dir of entries) {
      const worktreePath = path.join(worktreesDir, dir);
      const metadataPath = path.join(worktreePath, '.agent0.json');

      try {
        await fs.access(metadataPath);
        const content = await fs.readFile(metadataPath, 'utf-8');
        const metadata = JSON.parse(content) as WorktreeMetadata;

        // Filter by type if specified
        if (!type || metadata.type === type) {
          results.push({ worktreePath, metadata });
        }
      } catch {
        // Skip if no metadata file or can't parse
      }
    }
  } catch (error) {
    console.error(`[SessionLookup] Error finding all sessions:`, error);
  }

  return results;
}

/**
 * Find a session by prefix (for resume commands that use short IDs)
 *
 * @param prefix - Prefix of session ID (e.g., first 8 chars)
 * @returns SessionLookupResult or undefined if not found
 */
export async function findSessionByPrefix(
  prefix: string
): Promise<SessionLookupResult | undefined> {
  // Use the same logic as findSession since it already handles short IDs
  return findSession(prefix);
}

/**
 * Synchronous version of findSession for use in startup/recovery
 * Note: Prefer async version when possible
 */
export function findSessionSync(sessionId: string): SessionLookupResult | undefined {
  const worktreesDir = getSessionsDir();
  const shortId = extractShortId(sessionId);

  try {
    if (!fsSync.existsSync(worktreesDir)) return undefined;

    const entries = fsSync.readdirSync(worktreesDir);

    // Match new patterns:
    // - investigation-{shortId} for investigations
    // - plans-{shortId} for coordinators
    // - {repo}-coding-{shortId} for coding sessions
    const match = entries.find(
      (dir) =>
        dir === `investigation-${shortId}` ||
        dir === `plans-${shortId}` ||
        dir.endsWith(`-coding-${shortId}`)
    );

    if (!match) return undefined;

    const worktreePath = path.join(worktreesDir, match);
    const metadataPath = path.join(worktreePath, '.agent0.json');

    if (!fsSync.existsSync(metadataPath)) return undefined;

    const content = fsSync.readFileSync(metadataPath, 'utf-8');
    const metadata = JSON.parse(content) as WorktreeMetadata;

    return { worktreePath, metadata };
  } catch (error) {
    console.error(`[SessionLookup] Error in sync find:`, error);
    return undefined;
  }
}

/**
 * Check if a session exists by ID
 */
export async function sessionExists(sessionId: string): Promise<boolean> {
  const result = await findSession(sessionId);
  return result !== undefined;
}

/**
 * Find a coding session by coordinator ID and repo
 *
 * @param coordinatorId - Parent coordinator's session ID
 * @param repo - Repository name (e.g., 'live-api')
 * @returns SessionLookupResult or undefined if not found
 */
export async function findCodingSession(
  coordinatorId: string,
  repo: string,
  provider?: string
): Promise<SessionLookupResult | undefined> {
  const sessions = await findCodingSessions(coordinatorId);
  return sessions.find(c => {
    const meta = c.metadata as CodingSessionMetadata;
    if (meta.repo !== repo) return false;
    if (provider && meta.provider) return meta.provider === provider;
    return true;
  });
}



/**
 * Delete a session by removing its worktree and metadata
 * Note: This is a placeholder - actual worktree removal should be done via git worktree remove
 */
export async function deleteSession(sessionId: string): Promise<boolean> {
  const result = await findSession(sessionId);
  if (!result) return false;

  // Note: Don't actually delete here - let the worktree manager handle it
  // This function is just for documentation purposes
  console.log(`[SessionLookup] Session ${sessionId} found at ${result.worktreePath}`);
  console.log(`[SessionLookup] Use worktree manager to delete`);

  return true;
}

/**
 * Find a coding session by its thread timestamp in #agent0-coding
 * This is used by the Slack bot to detect follow-up messages in coding threads
 *
 * Note: findSessionByThread() now handles all session types including coding sessions,
 * so this function is kept for explicit coding-session-only lookups.
 *
 * @param threadTs - Slack thread timestamp in the coding channel
 * @returns SessionLookupResult or undefined if not found
 */
export async function findCodingSessionByThread(
  threadTs: string
): Promise<SessionLookupResult | undefined> {
  const worktreesDir = getSessionsDir();

  try {
    const entries = await fs.readdir(worktreesDir);

    for (const dir of entries) {
      // Only check coding session directories
      if (!dir.includes('-coding-')) {
        continue;
      }

      const worktreePath = path.join(worktreesDir, dir);
      const metadataPath = path.join(worktreePath, '.agent0.json');

      try {
        await fs.access(metadataPath);
        const content = await fs.readFile(metadataPath, 'utf-8');
        const metadata = JSON.parse(content) as WorktreeMetadata;

        // Only match coding type with matching slackThreadTs
        if (
          metadata.type === 'coding' &&
          (metadata as CodingSessionMetadata).slackThreadTs === threadTs
        ) {
          return { worktreePath, metadata };
        }
      } catch {
        // Skip if no metadata file or can't parse
      }
    }
  } catch (error) {
    console.error(`[SessionLookup] Error finding coding session by thread:`, error);
  }

  return undefined;
}

