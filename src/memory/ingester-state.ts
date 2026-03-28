/**
 * Ingester State Management
 *
 * Tracks which memories exist and their last update timestamps.
 * Enables updating memories in place rather than creating duplicates.
 */

import * as fs from 'fs';
import * as path from 'path';

// =============================================================================
// Types
// =============================================================================

export interface MemoryRecord {
  /** Path to the memory file relative to memoryPath */
  filePath: string;
  /** Type of memory */
  type: 'incident' | 'thread' | 'conversation';
  /** Channel ID */
  channelId: string;
  /** Channel name */
  channelName: string;
  /** Thread timestamp (for thread memories) */
  threadTs?: string;
  /** Timestamp of last message included in this memory */
  lastMessageTs: string;
  /** Number of messages included */
  messageCount: number;
  /** When this memory was last updated */
  lastUpdatedAt: string;
  /** When this memory was created */
  createdAt: string;
  /** True if the LLM classified this as low-value and skipped it */
  skipped?: boolean;
}

export interface IngesterState {
  version: number;
  /** Incident channel memories (keyed by channel ID) */
  incidents: Record<string, MemoryRecord>;
  /** Thread memories (keyed by channelId-threadTs) */
  threads: Record<string, MemoryRecord>;
  /** Conversation cluster memories (keyed by cluster ID) */
  conversations: Record<string, MemoryRecord>;
  /** Last tick timestamp */
  lastTickAt?: string;
}

const STATE_VERSION = 1;
const STATE_FILENAME = 'ingester-state.json';

// =============================================================================
// State Management Functions
// =============================================================================

/**
 * Get the state file path
 * State is stored in slack/ subdirectory to keep it with its related memories
 */
function getStatePath(memoryPath: string): string {
  return path.join(memoryPath, 'slack', STATE_FILENAME);
}

/**
 * Load ingester state from disk
 */
export function loadIngesterState(memoryPath: string): IngesterState {
  const statePath = getStatePath(memoryPath);

  if (!fs.existsSync(statePath)) {
    return createEmptyState();
  }

  try {
    const content = fs.readFileSync(statePath, 'utf-8');
    const state = JSON.parse(content) as IngesterState;

    // Validate version
    if (state.version !== STATE_VERSION) {
      console.warn(`Ingester state version mismatch (${state.version} vs ${STATE_VERSION}), starting fresh`);
      return createEmptyState();
    }

    return state;
  } catch (err) {
    console.error(`Failed to load ingester state: ${(err as Error).message}`);
    return createEmptyState();
  }
}

/**
 * Save ingester state to disk
 */
export function saveIngesterState(memoryPath: string, state: IngesterState): void {
  const statePath = getStatePath(memoryPath);

  // Ensure directory exists
  const dir = path.dirname(statePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Write atomically
  const tempPath = `${statePath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(state, null, 2));
  fs.renameSync(tempPath, statePath);
}

/**
 * Create empty state
 */
export function createEmptyState(): IngesterState {
  return {
    version: STATE_VERSION,
    incidents: {},
    threads: {},
    conversations: {},
  };
}

// =============================================================================
// State Update Helpers
// =============================================================================

/**
 * Get or create an incident memory record
 */
export function getIncidentRecord(
  state: IngesterState,
  channelId: string
): MemoryRecord | undefined {
  return state.incidents[channelId];
}

/**
 * Update or create an incident memory record
 */
export function upsertIncidentRecord(
  state: IngesterState,
  channelId: string,
  channelName: string,
  lastMessageTs: string,
  messageCount: number
): MemoryRecord {
  const now = new Date().toISOString();
  const existing = state.incidents[channelId];

  const record: MemoryRecord = {
    filePath: `slack/incidents/${sanitizeFilename(channelName)}.md`,
    type: 'incident',
    channelId,
    channelName,
    lastMessageTs,
    messageCount,
    lastUpdatedAt: now,
    createdAt: existing?.createdAt || now,
  };

  state.incidents[channelId] = record;
  return record;
}

/**
 * Get or create a thread memory record
 */
export function getThreadRecord(
  state: IngesterState,
  channelId: string,
  threadTs: string
): MemoryRecord | undefined {
  const key = `${channelId}-${threadTs}`;
  return state.threads[key];
}

/**
 * Update or create a thread memory record
 * Path format: channels/{channelName}/{YYYYMMDDHHMM}-{short-title}.md
 */
export function upsertThreadRecord(
  state: IngesterState,
  channelId: string,
  channelName: string,
  threadTs: string,
  lastMessageTs: string,
  messageCount: number,
  title?: string
): MemoryRecord {
  const now = new Date().toISOString();
  const key = `${channelId}-${threadTs}`;
  const existing = state.threads[key];

  // If updating an existing record, keep the original filename (title may have changed)
  if (existing) {
    existing.lastMessageTs = lastMessageTs;
    existing.messageCount = messageCount;
    existing.lastUpdatedAt = now;
    return existing;
  }

  // Generate readable filename: YYYYMMDDHHMM-short-title.md
  const datePrefix = tsToDatePrefix(threadTs);
  const sanitizedChannel = sanitizeFilename(channelName);
  const titleSlug = title ? slugifyTitle(title) : getShortId(threadTs);

  const record: MemoryRecord = {
    filePath: `slack/channels/${sanitizedChannel}/${datePrefix}-${titleSlug}.md`,
    type: 'thread',
    channelId,
    channelName,
    threadTs,
    lastMessageTs,
    messageCount,
    lastUpdatedAt: now,
    createdAt: now,
  };

  state.threads[key] = record;
  return record;
}

/**
 * Get or create a conversation memory record
 */
export function getConversationRecord(
  state: IngesterState,
  clusterId: string
): MemoryRecord | undefined {
  return state.conversations[clusterId];
}

/**
 * Update or create a conversation memory record
 * Path format: conversations/{channelName}/{YYYYMMDDHHMM}-{short-title}.md
 */
export function upsertConversationRecord(
  state: IngesterState,
  clusterId: string,
  channelId: string,
  channelName: string,
  lastMessageTs: string,
  messageCount: number,
  title?: string
): MemoryRecord {
  const now = new Date().toISOString();
  const existing = state.conversations[clusterId];

  // If updating an existing record, keep the original filename (title may have changed)
  if (existing) {
    existing.lastMessageTs = lastMessageTs;
    existing.messageCount = messageCount;
    existing.lastUpdatedAt = now;
    return existing;
  }

  // Extract timestamp from cluster ID (format: channelId-timestamp)
  const clusterTs = clusterId.split('-').slice(1).join('-') || lastMessageTs;
  const datePrefix = tsToDatePrefix(clusterTs);
  const titleSlug = title ? slugifyTitle(title) : getShortId(clusterTs);
  const sanitizedChannel = sanitizeFilename(channelName);

  const record: MemoryRecord = {
    filePath: `slack/conversations/${sanitizedChannel}/${datePrefix}-${titleSlug}.md`,
    type: 'conversation',
    channelId,
    channelName,
    lastMessageTs,
    messageCount,
    lastUpdatedAt: now,
    createdAt: now,
  };

  state.conversations[clusterId] = record;
  return record;
}

/**
 * Check if a memory needs updating (has new messages)
 */
export function needsUpdate(
  record: MemoryRecord | undefined,
  newLastMessageTs: string
): boolean {
  if (!record) return true;
  return newLastMessageTs > record.lastMessageTs;
}

/**
 * Get statistics from state
 */
export function getStateStats(state: IngesterState): {
  incidentCount: number;
  threadCount: number;
  conversationCount: number;
  totalMemories: number;
} {
  const incidentCount = Object.keys(state.incidents).length;
  const threadCount = Object.keys(state.threads).length;
  const conversationCount = Object.keys(state.conversations).length;

  return {
    incidentCount,
    threadCount,
    conversationCount,
    totalMemories: incidentCount + threadCount + conversationCount,
  };
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Sanitize a string for use as a filename
 */
function sanitizeFilename(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Convert Slack timestamp to date-based filename prefix
 * Format: YYYYMMDD-HHMM
 */
function tsToDatePrefix(ts: string): string {
  const date = new Date(parseFloat(ts) * 1000);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${year}${month}${day}-${hour}${minute}`;
}

/**
 * Get short ID from thread timestamp (last 6 chars for uniqueness)
 */
function getShortId(ts: string): string {
  // Remove the dot and take last 6 chars
  return ts.replace('.', '').slice(-6);
}

/**
 * Convert a title to a URL-friendly slug
 * Example: "Why are checkouts slow?" -> "why-are-checkouts-slow"
 */
function slugifyTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '') // Remove special chars except spaces and hyphens
    .replace(/\s+/g, '-') // Replace spaces with hyphens
    .replace(/-+/g, '-') // Collapse multiple hyphens
    .replace(/^-|-$/g, '') // Remove leading/trailing hyphens
    .slice(0, 50); // Limit length to avoid super long filenames
}
