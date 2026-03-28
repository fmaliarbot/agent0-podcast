/**
 * Shared RBAC configuration.
 *
 * Single source of truth for all role-based access control settings,
 * imported by both the Slack bot (entry gate + role resolution) and
 * the daemon (skill/tool/env filtering).
 *
 * Environment variables (all required when RBAC_MODE != "off"):
 *   RBAC_MODE              - "off" | "shadow" | "enforce"
 *   RBAC_BASE_ROLE         - Role required to use the bot (e.g. "user" → a0-user group)
 *   RBAC_ADMIN_ROLE        - Role that bypasses all skill filtering (e.g. "admin" → a0-admin group)
 *   RBAC_GROUP_PREFIX      - Prefix for Slack user groups (default: "a0-")
 *   AUTH_REQUIRE_ROLE      - Whether the base role gate is enforced (default: "true")
 *   ALLOWED_EMAIL_DOMAINS  - Comma-separated email domains, "*" to disable (default: "fanatics.live,collectfanatics.com")
 */

export type RbacMode = 'off' | 'shadow' | 'enforce';

export interface RbacConfig {
  /** off = no filtering, shadow = log-only, enforce = active filtering */
  mode: RbacMode;
  /** Role required to use the bot at all (maps to {groupPrefix}{baseRole} Slack group) */
  baseRole: string;
  /** Role that bypasses all skill-level RBAC filtering (maps to {groupPrefix}{adminRole} Slack group) */
  adminRole: string;
  /** Prefix for Slack user group handles used for role resolution */
  groupPrefix: string;
  /** Whether the base role entry gate is enforced */
  requireRole: boolean;
  /** Email domains allowed to use the bot. Empty or ["*"] disables the check. */
  allowedEmailDomains: string[];
}

function parseEmailDomains(raw: string): string[] {
  return raw.split(',').map(d => d.trim().toLowerCase()).filter(Boolean);
}

function requireEnv(name: string, mode: RbacMode): string {
  const value = process.env[name];
  if (!value && mode !== 'off') {
    throw new Error(`[RBAC] ${name} is required when RBAC_MODE=${mode}`);
  }
  return value || '';
}

const mode = (process.env.RBAC_MODE as RbacMode) || 'off';

export const rbacConfig: RbacConfig = {
  mode,
  baseRole: requireEnv('RBAC_BASE_ROLE', mode),
  adminRole: requireEnv('RBAC_ADMIN_ROLE', mode),
  groupPrefix: process.env.RBAC_GROUP_PREFIX || 'a0-',
  requireRole: process.env.AUTH_REQUIRE_ROLE !== 'false',
  allowedEmailDomains: parseEmailDomains(process.env.ALLOWED_EMAIL_DOMAINS || 'fanatics.live,collectfanatics.com'),
};
