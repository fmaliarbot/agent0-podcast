import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { RoleSnapshot, RoleSnapshotData, resetRoleSnapshot } from '../../daemon/rbac/role-snapshot';

const TEST_SNAPSHOT_DIR = path.join(__dirname, '..', 'fixtures', 'test-rbac-snapshot');
const TEST_SNAPSHOT_PATH = path.join(TEST_SNAPSHOT_DIR, 'role-snapshot.json');

const SAMPLE_SNAPSHOT: RoleSnapshotData = {
  version: 1,
  baseRole: 'user',
  groupPrefix: 'a0-',
  roles: {
    user: { slackGroupHandle: 'a0-user', description: 'Base bot access' },
    eng: { slackGroupHandle: 'a0-eng', description: 'Engineering team' },
    admin: { slackGroupHandle: 'a0-admin', description: 'Admin access' },
    'db-access': { slackGroupHandle: 'a0-db-access', description: 'Database access' },
  },
};

describe('RoleSnapshot', () => {
  beforeEach(() => {
    resetRoleSnapshot();
    fs.mkdirSync(TEST_SNAPSHOT_DIR, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(TEST_SNAPSHOT_DIR, { recursive: true, force: true });
    resetRoleSnapshot();
  });

  it('loads snapshot from disk', () => {
    fs.writeFileSync(TEST_SNAPSHOT_PATH, JSON.stringify(SAMPLE_SNAPSHOT, null, 2));
    const snapshot = new RoleSnapshot({ snapshotPath: TEST_SNAPSHOT_PATH });

    expect(snapshot.getRoleNames()).toEqual(['user', 'eng', 'admin', 'db-access']);
    expect(snapshot.baseRole).toBe('user');
    expect(snapshot.groupPrefix).toBe('a0-');
  });

  it('uses default snapshot when file is missing', () => {
    const snapshot = new RoleSnapshot({ snapshotPath: path.join(TEST_SNAPSHOT_DIR, 'nonexistent.json') });

    expect(snapshot.getRoleNames()).toEqual(['user']);
    expect(snapshot.baseRole).toBe('user');
  });

  it('uses default snapshot when file is invalid JSON', () => {
    fs.writeFileSync(TEST_SNAPSHOT_PATH, 'not valid json');
    const snapshot = new RoleSnapshot({ snapshotPath: TEST_SNAPSHOT_PATH });

    expect(snapshot.getRoleNames()).toEqual(['user']);
  });

  it('validateRoles filters out unknown roles', () => {
    fs.writeFileSync(TEST_SNAPSHOT_PATH, JSON.stringify(SAMPLE_SNAPSHOT));
    const snapshot = new RoleSnapshot({ snapshotPath: TEST_SNAPSHOT_PATH });

    const valid = snapshot.validateRoles(['user', 'eng', 'spoofed-admin', 'hacker']);
    expect(valid).toEqual(['user', 'eng']);
  });

  it('validateRoles returns empty for all-invalid roles', () => {
    fs.writeFileSync(TEST_SNAPSHOT_PATH, JSON.stringify(SAMPLE_SNAPSHOT));
    const snapshot = new RoleSnapshot({ snapshotPath: TEST_SNAPSHOT_PATH });

    const valid = snapshot.validateRoles(['fake', 'spoofed']);
    expect(valid).toEqual([]);
  });

  it('hasBaseAccess checks for base role presence', () => {
    fs.writeFileSync(TEST_SNAPSHOT_PATH, JSON.stringify(SAMPLE_SNAPSHOT));
    const snapshot = new RoleSnapshot({ snapshotPath: TEST_SNAPSHOT_PATH });

    expect(snapshot.hasBaseAccess(['user', 'eng'])).toBe(true);
    expect(snapshot.hasBaseAccess(['eng'])).toBe(false);
    expect(snapshot.hasBaseAccess([])).toBe(false);
  });

  it('getGroupHandle returns handle for known roles', () => {
    fs.writeFileSync(TEST_SNAPSHOT_PATH, JSON.stringify(SAMPLE_SNAPSHOT));
    const snapshot = new RoleSnapshot({ snapshotPath: TEST_SNAPSHOT_PATH });

    expect(snapshot.getGroupHandle('eng')).toBe('a0-eng');
    expect(snapshot.getGroupHandle('admin')).toBe('a0-admin');
    expect(snapshot.getGroupHandle('unknown')).toBeUndefined();
  });

  it('updateFromSync replaces data and persists to disk', () => {
    const snapshot = new RoleSnapshot({ snapshotPath: TEST_SNAPSHOT_PATH });

    const newData: RoleSnapshotData = {
      version: 2,
      baseRole: 'user',
      groupPrefix: 'a0-',
      roles: {
        user: { slackGroupHandle: 'a0-user', description: 'Base' },
        eng: { slackGroupHandle: 'a0-eng', description: 'Eng' },
        'new-role': { slackGroupHandle: 'a0-new-role', description: 'New' },
      },
    };

    snapshot.updateFromSync(newData);

    expect(snapshot.getRoleNames()).toEqual(['user', 'eng', 'new-role']);
    expect(snapshot.snapshot.version).toBe(2);

    // Verify persisted to disk
    const diskData = JSON.parse(fs.readFileSync(TEST_SNAPSHOT_PATH, 'utf-8'));
    expect(diskData.version).toBe(2);
    expect(Object.keys(diskData.roles)).toEqual(['user', 'eng', 'new-role']);
  });

  it('updateFromSync rejects invalid data', () => {
    fs.writeFileSync(TEST_SNAPSHOT_PATH, JSON.stringify(SAMPLE_SNAPSHOT));
    const snapshot = new RoleSnapshot({ snapshotPath: TEST_SNAPSHOT_PATH });

    snapshot.updateFromSync({ version: 0, roles: null } as any);
    expect(snapshot.getRoleNames()).toEqual(['user', 'eng', 'admin', 'db-access']);

    snapshot.updateFromSync({} as any);
    expect(snapshot.getRoleNames()).toEqual(['user', 'eng', 'admin', 'db-access']);
  });
});
