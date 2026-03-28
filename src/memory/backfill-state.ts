/**
 * Backfill State Management
 *
 * Tracks progress of historical backfill across restarts.
 * State is persisted to /memory/backfill-state.json
 */

import * as fs from 'fs';
import * as path from 'path';

// =============================================================================
// Types
// =============================================================================

export type BackfillChannelStatus = 'pending' | 'in_progress' | 'complete' | 'error';

export interface BackfillChannelState {
  name: string;
  lastMessageTs: string; // Latest message timestamp in the channel
  lastBackfilledAt?: string; // ISO 8601 datetime when last backfilled
  messageCount: number;
  status: BackfillChannelStatus;
  error?: string; // Error message if status is 'error'
}

export interface BackfillState {
  version: 1;
  lastRun?: string; // ISO 8601 datetime
  channels: Record<string, BackfillChannelState>; // channel ID -> state
}

// =============================================================================
// State File Operations
// =============================================================================

const STATE_FILE_NAME = 'backfill-state.json';

/**
 * Get the path to the backfill state file
 * State is stored in slack/ subdirectory with related memories
 */
export function getBackfillStatePath(memoryPath: string): string {
  return path.join(memoryPath, 'slack', STATE_FILE_NAME);
}

/**
 * Create an empty backfill state
 */
export function createEmptyState(): BackfillState {
  return {
    version: 1,
    channels: {},
  };
}

/**
 * Load backfill state from disk
 * Returns empty state if file doesn't exist
 */
export function loadBackfillState(memoryPath: string): BackfillState {
  const statePath = getBackfillStatePath(memoryPath);

  try {
    if (fs.existsSync(statePath)) {
      const content = fs.readFileSync(statePath, 'utf-8');
      const state = JSON.parse(content) as BackfillState;

      // Validate version
      if (state.version !== 1) {
        console.warn(`Unknown backfill state version: ${state.version}, starting fresh`);
        return createEmptyState();
      }

      return state;
    }
  } catch (err) {
    console.error(`Failed to load backfill state from ${statePath}:`, err);
  }

  return createEmptyState();
}

/**
 * Save backfill state to disk with atomic write
 * Writes to a temp file first, then renames to avoid corruption
 */
export function saveBackfillState(memoryPath: string, state: BackfillState): void {
  const statePath = getBackfillStatePath(memoryPath);
  const tempPath = `${statePath}.tmp`;

  try {
    // Ensure directory exists
    const dir = path.dirname(statePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Write to temp file first
    fs.writeFileSync(tempPath, JSON.stringify(state, null, 2));

    // Atomic rename
    fs.renameSync(tempPath, statePath);
  } catch (err) {
    // Clean up temp file if it exists
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

// =============================================================================
// State Mutations
// =============================================================================

/**
 * Mark a channel as starting backfill
 */
export function markChannelInProgress(
  state: BackfillState,
  channelId: string,
  channelName: string
): BackfillState {
  return {
    ...state,
    channels: {
      ...state.channels,
      [channelId]: {
        ...state.channels[channelId],
        name: channelName,
        status: 'in_progress',
        lastMessageTs: state.channels[channelId]?.lastMessageTs || '0',
        messageCount: state.channels[channelId]?.messageCount || 0,
      },
    },
  };
}

/**
 * Mark a channel as complete
 */
export function markChannelComplete(
  state: BackfillState,
  channelId: string,
  lastMessageTs: string,
  messageCount: number
): BackfillState {
  const now = new Date().toISOString();
  return {
    ...state,
    lastRun: now,
    channels: {
      ...state.channels,
      [channelId]: {
        ...state.channels[channelId],
        lastMessageTs,
        lastBackfilledAt: now,
        messageCount,
        status: 'complete',
        error: undefined,
      },
    },
  };
}

/**
 * Mark a channel as errored
 */
export function markChannelError(
  state: BackfillState,
  channelId: string,
  error: string
): BackfillState {
  return {
    ...state,
    channels: {
      ...state.channels,
      [channelId]: {
        ...state.channels[channelId],
        status: 'error',
        error,
      },
    },
  };
}

/**
 * Add a new channel to track (discovered but not yet backfilled)
 */
export function addChannelToTrack(
  state: BackfillState,
  channelId: string,
  channelName: string
): BackfillState {
  // Don't overwrite if channel already exists
  if (state.channels[channelId]) {
    return state;
  }

  return {
    ...state,
    channels: {
      ...state.channels,
      [channelId]: {
        name: channelName,
        lastMessageTs: '0',
        messageCount: 0,
        status: 'pending',
      },
    },
  };
}

// =============================================================================
// State Queries
// =============================================================================

/**
 * Get channels that need backfill (pending or errored)
 */
export function getChannelsNeedingBackfill(state: BackfillState): string[] {
  return Object.entries(state.channels)
    .filter(([, channel]) => channel.status === 'pending' || channel.status === 'error')
    .map(([id]) => id);
}

/**
 * Get channels that may have new messages since last backfill
 * Used for incremental mode
 */
export function getChannelsForIncrementalUpdate(state: BackfillState): string[] {
  return Object.entries(state.channels)
    .filter(([, channel]) => channel.status === 'complete')
    .map(([id]) => id);
}

/**
 * Check if a channel has been backfilled
 */
export function isChannelBackfilled(state: BackfillState, channelId: string): boolean {
  return state.channels[channelId]?.status === 'complete';
}

/**
 * Get the last message timestamp for a channel
 * Returns '0' if channel not tracked
 */
export function getChannelLastMessageTs(state: BackfillState, channelId: string): string {
  return state.channels[channelId]?.lastMessageTs || '0';
}

/**
 * Get summary statistics for the backfill state
 */
export function getBackfillStats(state: BackfillState): {
  total: number;
  pending: number;
  inProgress: number;
  complete: number;
  error: number;
  totalMessages: number;
} {
  const channels = Object.values(state.channels);
  return {
    total: channels.length,
    pending: channels.filter((c) => c.status === 'pending').length,
    inProgress: channels.filter((c) => c.status === 'in_progress').length,
    complete: channels.filter((c) => c.status === 'complete').length,
    error: channels.filter((c) => c.status === 'error').length,
    totalMessages: channels.reduce((sum, c) => sum + c.messageCount, 0),
  };
}
