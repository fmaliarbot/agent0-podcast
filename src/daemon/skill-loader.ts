/**
 * Skill Loader
 *
 * Reads a manifest.json from the agentskills repo and provides
 * filtered skill metadata for building CLI tool permissions and
 * system prompt skill sections.
 *
 * Skills live only in the agentskills repo — nothing is installed into
 * ~/.claude/skills/. The prompt directs Claude to Read the SKILL.md
 * from the repo path, and mode/repo filtering ensures Claude only
 * sees skills relevant to the current session.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { rbacConfig } from '../rbac/config';

export interface SkillManifestEntry {
  path: string;
  description: string;
  requiredTools: string[];
  requiredEnvVars: string[];
  modes: string[];
  repos: string[];
  promptHint?: string;
  /** Slack roles required (OR logic: user needs any one). Omit for unrestricted access. */
  slackRoles?: string[];
  /** Restrict to specific environments (e.g., ["dev"]). Omit to load in all environments. */
  environments?: string[];
}

export interface SkillManifest {
  skills: Record<string, SkillManifestEntry>;
}

export interface LoadedSkills {
  /** Deduplicated tool permission patterns to merge into --allowedTools */
  tools: string[];
  /** Formatted prompt section listing available skills */
  promptSection: string;
  /** Number of applicable skills found */
  skillCount: number;
  /** Names of skills that passed all filters */
  names: string[];
  /** Env var names collected from accessible skills (union of all requiredEnvVars) */
  allowedEnvVars: string[];
  /** Env var names from role-filtered skills that should be denied */
  deniedEnvVars: string[];
  /** Names of skills that were filtered out due to role restrictions */
  roleFiltered: string[];
}

const DEFAULT_SKILLS_REPO_PATH = '/repos/agentskills';

export class SkillLoader {
  private manifest: SkillManifest | null = null;
  private lastLoadTime = 0;
  private readonly cacheTtlMs: number;
  private readonly skillsRepoPath: string;

  constructor(options?: { skillsRepoPath?: string; cacheTtlMs?: number }) {
    this.skillsRepoPath = options?.skillsRepoPath
      || process.env.SKILLS_REPO_PATH
      || DEFAULT_SKILLS_REPO_PATH;
    this.cacheTtlMs = options?.cacheTtlMs ?? 60_000;
  }

  /**
   * Load or return cached manifest from disk.
   * Returns null if the agentskills repo is unavailable (graceful degradation).
   */
  private loadManifest(): SkillManifest | null {
    const now = Date.now();
    if (this.manifest && (now - this.lastLoadTime) < this.cacheTtlMs) {
      return this.manifest;
    }

    const manifestPath = path.join(this.skillsRepoPath, 'manifest.json');
    try {
      const raw = fs.readFileSync(manifestPath, 'utf-8');
      this.manifest = JSON.parse(raw) as SkillManifest;
      this.lastLoadTime = now;
      return this.manifest;
    } catch (err) {
      console.warn(`[SkillLoader] Could not load manifest at ${manifestPath}: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /**
   * Get applicable skills for a session, filtered by mode, repo, environment, and user roles.
   */
  getSkillsForSession(mode: string, repo?: string, userRoles?: string[]): LoadedSkills {
    const manifest = this.loadManifest();
    if (!manifest) {
      return { tools: [], promptSection: '', skillCount: 0, names: [], allowedEnvVars: [], deniedEnvVars: [], roleFiltered: [] };
    }

    const applicable: [string, SkillManifestEntry][] = [];
    const roleFiltered: string[] = [];
    const roleFilteredSkills: SkillManifestEntry[] = [];
    const currentEnv = process.env.ENVIRONMENT || 'local';

    for (const [name, skill] of Object.entries(manifest.skills)) {
      if (!skill.modes.includes(mode)) continue;

      if (skill.repos.length > 0 && !skill.repos.includes('*')) {
        if (repo && !skill.repos.includes(repo)) continue;
      }

      const envMissing = skill.requiredEnvVars.some(v => !process.env[v]);
      if (envMissing) continue;

      if (skill.environments?.length && !skill.environments.includes(currentEnv)) continue;

      if (skill.slackRoles?.length) {
        const isAdmin = userRoles?.includes(rbacConfig.adminRole);
        if (!isAdmin && (!userRoles || !skill.slackRoles.some(r => userRoles.includes(r)))) {
          roleFiltered.push(name);
          roleFilteredSkills.push(skill);
          continue;
        }
      }

      applicable.push([name, skill]);
    }

    const toolSet = new Set<string>();
    const envVarSet = new Set<string>();
    for (const [, skill] of applicable) {
      for (const tool of skill.requiredTools) {
        if (tool.includes('/')) {
          const resolved = tool.replace(
            /Bash\(([^:]+)/,
            (_, p: string) => `Bash(${this.skillsRepoPath}/${p}`
          );
          toolSet.add(resolved);
        } else {
          toolSet.add(tool);
        }
      }
      for (const envVar of skill.requiredEnvVars) {
        envVarSet.add(envVar);
      }
    }

    const deniedEnvVarSet = new Set<string>();
    for (const skill of roleFilteredSkills) {
      for (const envVar of skill.requiredEnvVars) {
        if (!envVarSet.has(envVar)) {
          deniedEnvVarSet.add(envVar);
        }
      }
    }

    const lines = applicable.map(([name, skill]) => {
      const skillPath = `${this.skillsRepoPath}/${skill.path}`;
      let line = `- ${name}: ${skill.description} — read ${skillPath}`;
      if (skill.promptHint) {
        line += `\n  ${skill.promptHint}`;
      }
      return line;
    });

    const promptSection = lines.length > 0
      ? `AVAILABLE SKILLS:\nRead the relevant SKILL.md when you need these capabilities:\n${lines.join('\n')}`
      : '';

    return {
      tools: [...toolSet],
      promptSection,
      skillCount: applicable.length,
      names: applicable.map(([name]) => name),
      allowedEnvVars: [...envVarSet],
      deniedEnvVars: [...deniedEnvVarSet],
      roleFiltered,
    };
  }

  /**
   * Pull latest from the agentskills repo.
   * Non-fatal — if it fails, we use whatever's cached on disk.
   */
  async refresh(): Promise<void> {
    try {
      if (!fs.existsSync(path.join(this.skillsRepoPath, '.git'))) {
        console.warn(`[SkillLoader] No git repo at ${this.skillsRepoPath}, skipping refresh`);
        return;
      }
      execSync('git pull --ff-only', {
        cwd: this.skillsRepoPath,
        timeout: 15_000,
        stdio: 'pipe',
      });
      this.manifest = null; // force re-read on next access
      console.log('[SkillLoader] Refreshed agentskills repo');
    } catch (err) {
      console.warn(`[SkillLoader] Git pull failed (non-fatal): ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Expose the configured path for use in --add-dir */
  get repoPath(): string {
    return this.skillsRepoPath;
  }
}
