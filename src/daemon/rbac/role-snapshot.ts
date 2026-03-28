/**
 * Role Snapshot
 *
 * Hot-reloadable JSON file that defines valid RBAC roles for the daemon.
 * The Slack bot resolves user roles and passes them via NATS; the daemon
 * cross-verifies against this snapshot to prevent spoofing.
 *
 * The snapshot is auto-synced from the Slack bot every 30 minutes via NATS.
 * On daemon startup it loads from disk as a fallback.
 */

import * as fs from 'fs';
import * as path from 'path';

export interface RoleDefinition {
  slackGroupHandle: string;
  description: string;
}

export interface RoleSnapshotData {
  version: number;
  baseRole: string;
  groupPrefix: string;
  roles: Record<string, RoleDefinition>;
}

const DEFAULT_SNAPSHOT_PATH = '/data/rbac/role-snapshot.json';

const DEFAULT_SNAPSHOT: RoleSnapshotData = {
  version: 1,
  baseRole: 'user',
  groupPrefix: 'a0-',
  roles: {
    user: { slackGroupHandle: 'a0-user', description: 'Base bot access' },
  },
};

export class RoleSnapshot {
  private data: RoleSnapshotData = DEFAULT_SNAPSHOT;
  private snapshotPath: string;
  private lastLoadTime = 0;
  private readonly cacheTtlMs: number;
  private watcher: fs.FSWatcher | null = null;

  constructor(options?: { snapshotPath?: string; cacheTtlMs?: number }) {
    this.snapshotPath = options?.snapshotPath || process.env.RBAC_SNAPSHOT_PATH || DEFAULT_SNAPSHOT_PATH;
    this.cacheTtlMs = options?.cacheTtlMs ?? 30_000;
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.snapshotPath)) {
        const raw = fs.readFileSync(this.snapshotPath, 'utf-8');
        const parsed = JSON.parse(raw) as RoleSnapshotData;
        if (parsed.version && parsed.roles) {
          this.data = parsed;
          this.lastLoadTime = Date.now();
          console.log(`[RoleSnapshot] Loaded ${Object.keys(parsed.roles).length} roles from ${this.snapshotPath}`);
        }
      }
    } catch (err) {
      console.warn(`[RoleSnapshot] Failed to load snapshot: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Start watching the snapshot file for changes (hot-reload).
   */
  startWatching(): void {
    if (this.watcher) return;
    const dir = path.dirname(this.snapshotPath);
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.watcher = fs.watch(dir, (_event, filename) => {
        if (filename === path.basename(this.snapshotPath)) {
          console.log('[RoleSnapshot] Detected file change, reloading...');
          this.load();
        }
      });
    } catch (err) {
      console.warn(`[RoleSnapshot] Could not watch ${dir}: ${err instanceof Error ? err.message : err}`);
    }
  }

  stopWatching(): void {
    this.watcher?.close();
    this.watcher = null;
  }

  /**
   * Update snapshot from a NATS sync message (sent by the Slack bot).
   */
  updateFromSync(data: RoleSnapshotData): void {
    if (!data.version || !data.roles) {
      console.warn('[RoleSnapshot] Invalid sync data, ignoring');
      return;
    }
    this.data = data;
    this.lastLoadTime = Date.now();

    try {
      const dir = path.dirname(this.snapshotPath);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.snapshotPath, JSON.stringify(data, null, 2));
      console.log(`[RoleSnapshot] Updated snapshot on disk (${Object.keys(data.roles).length} roles)`);
    } catch (err) {
      console.warn(`[RoleSnapshot] Failed to write snapshot: ${err instanceof Error ? err.message : err}`);
    }
  }

  get snapshot(): RoleSnapshotData {
    const now = Date.now();
    if (now - this.lastLoadTime > this.cacheTtlMs) {
      this.load();
    }
    return this.data;
  }

  get baseRole(): string {
    return this.data.baseRole;
  }

  get groupPrefix(): string {
    return this.data.groupPrefix;
  }

  /**
   * Filter a set of claimed roles to only those that exist in the snapshot.
   * Prevents spoofed roles from being accepted.
   */
  validateRoles(claimedRoles: string[]): string[] {
    return claimedRoles.filter(r => r in this.data.roles);
  }

  /**
   * Check if a user has the base role (minimum access).
   */
  hasBaseAccess(roles: string[]): boolean {
    return roles.includes(this.data.baseRole);
  }

  /**
   * Get all known role names.
   */
  getRoleNames(): string[] {
    return Object.keys(this.data.roles);
  }

  /**
   * Get the Slack group handle for a role.
   */
  getGroupHandle(role: string): string | undefined {
    return this.data.roles[role]?.slackGroupHandle;
  }
}

let instance: RoleSnapshot | null = null;

export function getRoleSnapshot(options?: { snapshotPath?: string }): RoleSnapshot {
  if (!instance) {
    instance = new RoleSnapshot(options);
  }
  return instance;
}

export function resetRoleSnapshot(): void {
  instance?.stopWatching();
  instance = null;
}
