import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  loadIngesterState,
  saveIngesterState,
  createEmptyState,
  upsertIncidentRecord,
  upsertThreadRecord,
  upsertConversationRecord,
  getIncidentRecord,
  getThreadRecord,
  needsUpdate,
  getStateStats,
} from '../../memory/ingester-state';

describe('ingester-state', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingester-state-test-'));
    // Create slack subdirectory since state file now lives at slack/ingester-state.json
    fs.mkdirSync(path.join(testDir, 'slack'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  describe('loadIngesterState', () => {
    it('returns empty state when file does not exist', () => {
      const state = loadIngesterState(testDir);

      expect(state.version).toBe(1);
      expect(state.incidents).toEqual({});
      expect(state.threads).toEqual({});
      expect(state.conversations).toEqual({});
    });

    it('loads existing state from file', () => {
      const existingState = {
        version: 1,
        incidents: {
          C123: {
            filePath: 'slack/incidents/inc-test.md',
            type: 'incident' as const,
            channelId: 'C123',
            channelName: 'inc-test',
            lastMessageTs: '1700000000.000000',
            messageCount: 50,
            lastUpdatedAt: '2024-01-15T10:00:00Z',
            createdAt: '2024-01-15T09:00:00Z',
          },
        },
        threads: {},
        conversations: {},
      };

      // Write to slack/ingester-state.json (the new path)
      fs.writeFileSync(
        path.join(testDir, 'slack', 'ingester-state.json'),
        JSON.stringify(existingState)
      );

      const state = loadIngesterState(testDir);

      expect(state.incidents['C123']).toBeDefined();
      expect(state.incidents['C123'].channelName).toBe('inc-test');
      expect(state.incidents['C123'].messageCount).toBe(50);
    });

    it('returns empty state for invalid JSON', () => {
      fs.writeFileSync(
        path.join(testDir, 'slack', 'ingester-state.json'),
        'not valid json'
      );

      const state = loadIngesterState(testDir);
      expect(state.version).toBe(1);
      expect(state.incidents).toEqual({});
    });

    it('returns empty state for version mismatch', () => {
      const oldVersionState = {
        version: 0,
        incidents: { C123: {} },
      };

      fs.writeFileSync(
        path.join(testDir, 'slack', 'ingester-state.json'),
        JSON.stringify(oldVersionState)
      );

      const state = loadIngesterState(testDir);
      expect(state.incidents).toEqual({}); // Fresh state
    });
  });

  describe('saveIngesterState', () => {
    it('creates file with state', () => {
      const state = createEmptyState();
      upsertIncidentRecord(state, 'C123', 'inc-test', '1700000000.000000', 25);

      saveIngesterState(testDir, state);

      const savedContent = fs.readFileSync(
        path.join(testDir, 'slack', 'ingester-state.json'),
        'utf-8'
      );
      const savedState = JSON.parse(savedContent);

      expect(savedState.incidents['C123']).toBeDefined();
      expect(savedState.incidents['C123'].messageCount).toBe(25);
    });

    it('creates directory if not exists', () => {
      const nestedDir = path.join(testDir, 'nested', 'path');
      const state = createEmptyState();

      saveIngesterState(nestedDir, state);

      // State file is in slack/ subdirectory
      expect(fs.existsSync(path.join(nestedDir, 'slack', 'ingester-state.json'))).toBe(true);
    });
  });

  describe('upsertIncidentRecord', () => {
    it('creates new record', () => {
      const state = createEmptyState();

      const record = upsertIncidentRecord(state, 'C123', 'inc-redis-down', '1700000000.000000', 50);

      // Path now includes slack/ prefix
      expect(record.filePath).toBe('slack/incidents/inc-redis-down.md');
      expect(record.type).toBe('incident');
      expect(record.channelId).toBe('C123');
      expect(record.channelName).toBe('inc-redis-down');
      expect(record.messageCount).toBe(50);
      expect(record.createdAt).toBeDefined();
      expect(state.incidents['C123']).toBe(record);
    });

    it('updates existing record preserving createdAt', () => {
      const state = createEmptyState();
      const firstRecord = upsertIncidentRecord(state, 'C123', 'inc-redis-down', '1700000000.000000', 50);
      const originalCreatedAt = firstRecord.createdAt;

      // Update with new data
      const updatedRecord = upsertIncidentRecord(state, 'C123', 'inc-redis-down', '1700001000.000000', 75);

      expect(updatedRecord.messageCount).toBe(75);
      expect(updatedRecord.lastMessageTs).toBe('1700001000.000000');
      expect(updatedRecord.createdAt).toBe(originalCreatedAt); // Preserved
      // lastUpdatedAt will be the same or different depending on timing - just verify it exists
      expect(updatedRecord.lastUpdatedAt).toBeDefined();
    });

    it('sanitizes channel name for filename', () => {
      const state = createEmptyState();
      const record = upsertIncidentRecord(state, 'C123', 'Inc-Redis!!Down', '1', 1);

      expect(record.filePath).toBe('slack/incidents/inc-redis-down.md');
    });
  });

  describe('upsertThreadRecord', () => {
    it('creates new thread record with date-based path', () => {
      const state = createEmptyState();

      const record = upsertThreadRecord(
        state,
        'C456',
        'liveoperations',
        '1700000000.000000',
        '1700001000.000000',
        15
      );

      // Path format: slack/channels/{channelName}/{YYYYMMDD-HHMM-titleSlug}.md
      // 1700000000 = Nov 14, 2023 17:13:20 UTC
      // When no title is provided, falls back to shortId (last 6 chars of ts)
      expect(record.filePath).toMatch(/^slack\/channels\/liveoperations\/\d{8}-\d{4}-000000\.md$/);
      expect(record.type).toBe('thread');
      expect(record.threadTs).toBe('1700000000.000000');
      expect(state.threads['C456-1700000000.000000']).toBe(record);
    });
  });

  describe('upsertConversationRecord', () => {
    it('creates new conversation record with date-based path', () => {
      const state = createEmptyState();

      const record = upsertConversationRecord(
        state,
        'C456-1700000000.000000',
        'C456',
        'general',
        '1700001000.000000',
        5
      );

      // Path format: slack/conversations/{channelName}/{YYYYMMDD-HHMM-shortId}.md
      expect(record.filePath).toMatch(/^slack\/conversations\/general\/\d{8}-\d{4}-000000\.md$/);
      expect(record.type).toBe('conversation');
      expect(state.conversations['C456-1700000000.000000']).toBe(record);
    });
  });

  describe('getIncidentRecord / getThreadRecord', () => {
    it('returns undefined for non-existent records', () => {
      const state = createEmptyState();

      expect(getIncidentRecord(state, 'C123')).toBeUndefined();
      expect(getThreadRecord(state, 'C456', '1700000000.000000')).toBeUndefined();
    });

    it('returns existing records', () => {
      const state = createEmptyState();
      upsertIncidentRecord(state, 'C123', 'inc-test', '1', 1);
      upsertThreadRecord(state, 'C456', 'general', '1700000000.000000', '1', 1);

      expect(getIncidentRecord(state, 'C123')).toBeDefined();
      expect(getThreadRecord(state, 'C456', '1700000000.000000')).toBeDefined();
    });
  });

  describe('needsUpdate', () => {
    it('returns true when record does not exist', () => {
      expect(needsUpdate(undefined, '1700000000.000000')).toBe(true);
    });

    it('returns true when new timestamp is greater', () => {
      const state = createEmptyState();
      const record = upsertIncidentRecord(state, 'C123', 'inc-test', '1700000000.000000', 1);

      expect(needsUpdate(record, '1700001000.000000')).toBe(true);
    });

    it('returns false when timestamp is same or older', () => {
      const state = createEmptyState();
      const record = upsertIncidentRecord(state, 'C123', 'inc-test', '1700000000.000000', 1);

      expect(needsUpdate(record, '1700000000.000000')).toBe(false);
      expect(needsUpdate(record, '1699999000.000000')).toBe(false);
    });
  });

  describe('getStateStats', () => {
    it('returns correct statistics', () => {
      const state = createEmptyState();
      upsertIncidentRecord(state, 'C1', 'inc-1', '1', 1);
      upsertIncidentRecord(state, 'C2', 'inc-2', '1', 1);
      upsertThreadRecord(state, 'C3', 'general', '1', '1', 1);
      upsertConversationRecord(state, 'conv-1', 'C4', 'random', '1', 1);

      const stats = getStateStats(state);

      expect(stats.incidentCount).toBe(2);
      expect(stats.threadCount).toBe(1);
      expect(stats.conversationCount).toBe(1);
      expect(stats.totalMemories).toBe(4);
    });
  });
});
