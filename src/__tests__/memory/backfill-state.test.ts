import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  loadBackfillState,
  saveBackfillState,
  createEmptyState,
  markChannelInProgress,
  markChannelComplete,
  markChannelError,
  addChannelToTrack,
  getChannelsNeedingBackfill,
  getChannelsForIncrementalUpdate,
  isChannelBackfilled,
  getChannelLastMessageTs,
  getBackfillStats,
  getBackfillStatePath,
} from '../../memory/backfill-state';

describe('backfill-state', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-state-test-'));
    // Create slack subdirectory since state file now lives at slack/backfill-state.json
    fs.mkdirSync(path.join(testDir, 'slack'), { recursive: true });
  });

  afterEach(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('createEmptyState', () => {
    it('creates state with version 1', () => {
      const state = createEmptyState();
      expect(state.version).toBe(1);
      expect(state.channels).toEqual({});
      expect(state.lastRun).toBeUndefined();
    });
  });

  describe('loadBackfillState', () => {
    it('returns empty state when file does not exist', () => {
      const state = loadBackfillState(testDir);
      expect(state.version).toBe(1);
      expect(state.channels).toEqual({});
    });

    it('loads existing state from file', () => {
      const existingState = {
        version: 1,
        lastRun: '2024-01-15T10:00:00Z',
        channels: {
          C123: {
            name: 'incident-test',
            lastMessageTs: '1705320000.000000',
            messageCount: 50,
            status: 'complete',
          },
        },
      };
      const statePath = getBackfillStatePath(testDir);
      fs.writeFileSync(statePath, JSON.stringify(existingState));

      const state = loadBackfillState(testDir);
      expect(state.version).toBe(1);
      expect(state.lastRun).toBe('2024-01-15T10:00:00Z');
      expect(state.channels.C123).toBeDefined();
      expect(state.channels.C123.name).toBe('incident-test');
    });

    it('returns empty state for invalid JSON', () => {
      const statePath = getBackfillStatePath(testDir);
      fs.writeFileSync(statePath, 'not valid json');

      const state = loadBackfillState(testDir);
      expect(state.version).toBe(1);
      expect(state.channels).toEqual({});
    });
  });

  describe('saveBackfillState', () => {
    it('writes state to file', () => {
      const state = createEmptyState();
      state.lastRun = '2024-01-15T10:00:00Z';

      saveBackfillState(testDir, state);

      const statePath = getBackfillStatePath(testDir);
      expect(fs.existsSync(statePath)).toBe(true);

      const content = fs.readFileSync(statePath, 'utf-8');
      const loaded = JSON.parse(content);
      expect(loaded.version).toBe(1);
      expect(loaded.lastRun).toBe('2024-01-15T10:00:00Z');
    });

    it('creates directory if it does not exist', () => {
      const nestedDir = path.join(testDir, 'nested', 'dir');
      const state = createEmptyState();

      saveBackfillState(nestedDir, state);

      const statePath = getBackfillStatePath(nestedDir);
      expect(fs.existsSync(statePath)).toBe(true);
    });

    it('uses atomic write (no temp file left behind)', () => {
      const state = createEmptyState();
      saveBackfillState(testDir, state);

      // State file is in slack/ subdirectory
      const slackDir = path.join(testDir, 'slack');
      const files = fs.readdirSync(slackDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toBe('backfill-state.json');
    });
  });

  describe('addChannelToTrack', () => {
    it('adds new channel with pending status', () => {
      const state = createEmptyState();
      const newState = addChannelToTrack(state, 'C123', 'incident-test');

      expect(newState.channels.C123).toBeDefined();
      expect(newState.channels.C123.name).toBe('incident-test');
      expect(newState.channels.C123.status).toBe('pending');
      expect(newState.channels.C123.lastMessageTs).toBe('0');
      expect(newState.channels.C123.messageCount).toBe(0);
    });

    it('does not overwrite existing channel', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C123', 'incident-test');
      state = markChannelComplete(state, 'C123', '1705320000.000000', 100);

      const newState = addChannelToTrack(state, 'C123', 'different-name');

      expect(newState.channels.C123.name).toBe('incident-test');
      expect(newState.channels.C123.status).toBe('complete');
    });
  });

  describe('markChannelInProgress', () => {
    it('sets status to in_progress', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C123', 'incident-test');

      const newState = markChannelInProgress(state, 'C123', 'incident-test');

      expect(newState.channels.C123.status).toBe('in_progress');
    });

    it('preserves existing data', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C123', 'incident-test');
      state = markChannelComplete(state, 'C123', '1705320000.000000', 100);

      const newState = markChannelInProgress(state, 'C123', 'incident-test');

      expect(newState.channels.C123.lastMessageTs).toBe('1705320000.000000');
      expect(newState.channels.C123.messageCount).toBe(100);
    });
  });

  describe('markChannelComplete', () => {
    it('sets status to complete with metadata', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C123', 'incident-test');

      const newState = markChannelComplete(state, 'C123', '1705320000.000000', 150);

      expect(newState.channels.C123.status).toBe('complete');
      expect(newState.channels.C123.lastMessageTs).toBe('1705320000.000000');
      expect(newState.channels.C123.messageCount).toBe(150);
      expect(newState.channels.C123.lastBackfilledAt).toBeDefined();
      expect(newState.lastRun).toBeDefined();
    });

    it('clears previous error', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C123', 'incident-test');
      state = markChannelError(state, 'C123', 'Previous error');

      const newState = markChannelComplete(state, 'C123', '1705320000.000000', 150);

      expect(newState.channels.C123.status).toBe('complete');
      expect(newState.channels.C123.error).toBeUndefined();
    });
  });

  describe('markChannelError', () => {
    it('sets status to error with message', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C123', 'incident-test');

      const newState = markChannelError(state, 'C123', 'API rate limited');

      expect(newState.channels.C123.status).toBe('error');
      expect(newState.channels.C123.error).toBe('API rate limited');
    });
  });

  describe('getChannelsNeedingBackfill', () => {
    it('returns pending and error channels', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C1', 'incident-1');
      state = addChannelToTrack(state, 'C2', 'incident-2');
      state = addChannelToTrack(state, 'C3', 'incident-3');
      state = addChannelToTrack(state, 'C4', 'incident-4');

      state = markChannelComplete(state, 'C1', '123', 10);
      state = markChannelInProgress(state, 'C2', 'incident-2');
      state = markChannelError(state, 'C3', 'error');
      // C4 stays pending

      const needingBackfill = getChannelsNeedingBackfill(state);

      expect(needingBackfill).toContain('C3'); // error
      expect(needingBackfill).toContain('C4'); // pending
      expect(needingBackfill).not.toContain('C1'); // complete
      expect(needingBackfill).not.toContain('C2'); // in_progress
    });
  });

  describe('getChannelsForIncrementalUpdate', () => {
    it('returns only complete channels', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C1', 'incident-1');
      state = addChannelToTrack(state, 'C2', 'incident-2');
      state = addChannelToTrack(state, 'C3', 'incident-3');

      state = markChannelComplete(state, 'C1', '123', 10);
      state = markChannelComplete(state, 'C2', '456', 20);
      // C3 stays pending

      const forIncremental = getChannelsForIncrementalUpdate(state);

      expect(forIncremental).toContain('C1');
      expect(forIncremental).toContain('C2');
      expect(forIncremental).not.toContain('C3');
    });
  });

  describe('isChannelBackfilled', () => {
    it('returns true for complete channels', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C1', 'incident-1');
      state = markChannelComplete(state, 'C1', '123', 10);

      expect(isChannelBackfilled(state, 'C1')).toBe(true);
    });

    it('returns false for non-complete channels', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C1', 'incident-1');

      expect(isChannelBackfilled(state, 'C1')).toBe(false);
    });

    it('returns false for unknown channels', () => {
      const state = createEmptyState();
      expect(isChannelBackfilled(state, 'C999')).toBe(false);
    });
  });

  describe('getChannelLastMessageTs', () => {
    it('returns last message timestamp for tracked channel', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C1', 'incident-1');
      state = markChannelComplete(state, 'C1', '1705320000.123456', 10);

      expect(getChannelLastMessageTs(state, 'C1')).toBe('1705320000.123456');
    });

    it('returns "0" for unknown channels', () => {
      const state = createEmptyState();
      expect(getChannelLastMessageTs(state, 'C999')).toBe('0');
    });
  });

  describe('getBackfillStats', () => {
    it('calculates statistics correctly', () => {
      let state = createEmptyState();
      state = addChannelToTrack(state, 'C1', 'incident-1');
      state = addChannelToTrack(state, 'C2', 'incident-2');
      state = addChannelToTrack(state, 'C3', 'incident-3');
      state = addChannelToTrack(state, 'C4', 'incident-4');
      state = addChannelToTrack(state, 'C5', 'incident-5');

      state = markChannelComplete(state, 'C1', '123', 100);
      state = markChannelComplete(state, 'C2', '456', 200);
      state = markChannelInProgress(state, 'C3', 'incident-3');
      state = markChannelError(state, 'C4', 'error');
      // C5 stays pending

      const stats = getBackfillStats(state);

      expect(stats.total).toBe(5);
      expect(stats.complete).toBe(2);
      expect(stats.inProgress).toBe(1);
      expect(stats.error).toBe(1);
      expect(stats.pending).toBe(1);
      expect(stats.totalMessages).toBe(300); // 100 + 200
    });

    it('returns zeros for empty state', () => {
      const state = createEmptyState();
      const stats = getBackfillStats(state);

      expect(stats.total).toBe(0);
      expect(stats.complete).toBe(0);
      expect(stats.totalMessages).toBe(0);
    });
  });
});
