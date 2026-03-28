/**
 * Role Resolver
 *
 * Resolves a Slack user's RBAC roles from Slack user group membership.
 * Group prefix and role names are configured via rbacConfig.
 *
 * Graceful degradation chain: Live Slack API > stale in-memory cache > daemon snapshot.
 */

import type { WebClient } from '@slack/web-api';
import { rbacConfig } from '../rbac/config';

export interface RoleResolution {
  authorized: boolean;
  roles: string[];
  displayName?: string;
  email?: string;
  reason?: string;
}

interface CachedGroupData {
  groups: Map<string, Set<string>>; // groupHandle -> Set<userId>
  fetchedAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export class RoleResolver {
  private client: WebClient;
  private cache: CachedGroupData | null = null;

  constructor(client: WebClient) {
    this.client = client;
  }

  /**
   * Resolve a user's RBAC roles from Slack group membership.
   */
  async resolveUserRoles(userId: string): Promise<RoleResolution> {
    try {
      const userInfo = await this.client.users.info({ user: userId });
      const profile = userInfo.user?.profile;
      const displayName = profile?.display_name || profile?.real_name || userId;
      const email = profile?.email;

      const groups = await this.fetchGroups();
      const roles: string[] = [];

      for (const [handle, members] of groups) {
        if (members.has(userId)) {
          const roleName = handle.replace(rbacConfig.groupPrefix, '');
          roles.push(roleName);
        }
      }

      const hasBaseAccess = roles.includes(rbacConfig.baseRole);

      if (!hasBaseAccess) {
        return {
          authorized: false,
          roles: [],
          displayName,
          email,
          reason: `User not in ${rbacConfig.groupPrefix}${rbacConfig.baseRole} group`,
        };
      }

      return { authorized: true, roles, displayName, email };
    } catch (err) {
      if (this.cache) {
        console.warn(`[RoleResolver] Slack API error, using stale cache: ${err instanceof Error ? err.message : err}`);
        return this.resolveFromCache(userId);
      }

      console.error(`[RoleResolver] Failed to resolve roles and no cache available: ${err instanceof Error ? err.message : err}`);
      return { authorized: false, roles: [], reason: 'Role resolution failed' };
    }
  }

  private resolveFromCache(userId: string): RoleResolution {
    if (!this.cache) {
      return { authorized: false, roles: [], reason: 'No cache available' };
    }

    const roles: string[] = [];
    for (const [handle, members] of this.cache.groups) {
      if (members.has(userId)) {
        roles.push(handle.replace(rbacConfig.groupPrefix, ''));
      }
    }

    const hasBaseAccess = roles.includes(rbacConfig.baseRole);
    return {
      authorized: hasBaseAccess,
      roles: hasBaseAccess ? roles : [],
      reason: hasBaseAccess ? undefined : `User not in ${rbacConfig.groupPrefix}${rbacConfig.baseRole} group (from cache)`,
    };
  }

  /**
   * Fetch all prefixed groups and their members.
   * Uses in-memory cache with 5-minute TTL.
   */
  private async fetchGroups(): Promise<Map<string, Set<string>>> {
    if (this.cache && Date.now() - this.cache.fetchedAt < CACHE_TTL_MS) {
      return this.cache.groups;
    }

    const groups = new Map<string, Set<string>>();

    const listResult = await this.client.usergroups.list({ include_users: true });
    if (!listResult.usergroups) return groups;

    for (const group of listResult.usergroups) {
      const handle = group.handle || '';
      if (!handle.startsWith(rbacConfig.groupPrefix)) continue;
      if (group.date_delete && group.date_delete > 0) continue;

      const members = new Set<string>(group.users || []);
      groups.set(handle, members);
    }

    this.cache = { groups, fetchedAt: Date.now() };
    console.log(`[RoleResolver] Refreshed group cache: ${groups.size} ${rbacConfig.groupPrefix}* groups found`);

    return groups;
  }

  /**
   * Build a snapshot of all group memberships for daemon sync.
   */
  async buildSnapshotData(): Promise<{
    version: number;
    baseRole: string;
    groupPrefix: string;
    roles: Record<string, { slackGroupHandle: string; description: string }>;
  }> {
    const groups = await this.fetchGroups();
    const roles: Record<string, { slackGroupHandle: string; description: string }> = {};

    for (const [handle] of groups) {
      const roleName = handle.replace(rbacConfig.groupPrefix, '');
      roles[roleName] = {
        slackGroupHandle: handle,
        description: `Slack group ${handle}`,
      };
    }

    return {
      version: 1,
      baseRole: rbacConfig.baseRole,
      groupPrefix: rbacConfig.groupPrefix,
      roles,
    };
  }

  /** Clear the in-memory cache (for testing). */
  clearCache(): void {
    this.cache = null;
  }
}
