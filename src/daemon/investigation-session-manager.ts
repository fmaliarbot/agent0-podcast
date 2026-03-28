/**
 * Investigation Session Manager
 *
 * Manages investigation sessions that run at /repos level using --session-id
 * for isolation (no git worktrees needed).
 *
 * For code changes (which need actual worktrees), see MultiRepoWorktreeManager.
 *
 * TODO: Consider consolidating with MultiRepoWorktreeManager. This class
 * handles investigation sessions (read-only, no worktrees), while
 * MultiRepoWorktreeManager handles coding sessions (with worktrees).
 * They share logic like ensureReposOnDefaultBranch.
 */

import { execSync, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface InvestigationSessionConfig {
  reposPath: string;      // e.g., /repos - where all repos live
  mainRepoPath: string;   // e.g., /repos/live-api - for backward compat
  worktreeBasePath: string; // e.g., /repos - base for worktrees
  maxWorktrees: number;
  idleTimeoutMs: number; // Cleanup after idle
  prefix: string; // e.g., 'investigation'
}

export interface Worktree {
  id: string;
  path: string;
  branch: string;
  investigationId: string | null;
  createdAt: Date;
  lastUsedAt: Date;
  status: 'available' | 'in-use' | 'cleaning';
}

export class InvestigationSessionManager {
  private config: InvestigationSessionConfig;
  private worktrees: Map<string, Worktree> = new Map();
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(config: Partial<InvestigationSessionConfig> = {}) {
    const reposPath = config.reposPath || process.env.REPOS_PATH || '/repos';
    this.config = {
      reposPath,
      mainRepoPath: config.mainRepoPath || process.env.MAIN_REPO_PATH || path.join(reposPath, 'live-api'),
      worktreeBasePath: config.worktreeBasePath || process.env.WORKTREE_BASE_PATH || reposPath,
      maxWorktrees: config.maxWorktrees || parseInt(process.env.MAX_WORKTREES || '50'),
      idleTimeoutMs: config.idleTimeoutMs || 60 * 60 * 1000, // 1 hour
      prefix: config.prefix || 'investigation',
    };
  }

  /**
   * Get the repos path (where investigations run)
   * Investigations no longer use worktrees - they run at /repos level
   */
  getReposPath(): string {
    return this.config.reposPath;
  }

  /**
   * Initialize the worktree manager
   * Note: For investigations, we no longer create/manage worktrees
   */
  async initialize(): Promise<void> {
    console.log('[InvestigationSessionManager] Initializing (simplified mode)...');
    console.log(`[InvestigationSessionManager] Repos path: ${this.config.reposPath}`);

    // Verify repos path exists
    if (!fs.existsSync(this.config.reposPath)) {
      throw new Error(`Repos path not found: ${this.config.reposPath}`);
    }

    // Legacy: discover any existing investigation worktrees for cleanup
    await this.discoverExistingWorktrees();

    // Start cleanup interval for legacy worktrees
    if (this.worktrees.size > 0) {
      console.log(`[InvestigationSessionManager] Found ${this.worktrees.size} legacy worktrees - will clean up`);
      this.startCleanupInterval();
    }

    console.log(`[InvestigationSessionManager] Initialized`);
  }

  /**
   * Ensure all repos under reposPath are on their default branch (main/master).
   * Investigations run from /repos with read-only intent, but Claude CLI has
   * unrestricted Bash access and may checkout other branches.
   */
  async ensureReposOnDefaultBranch(): Promise<void> {
    const reposPath = this.config.reposPath;
    const entries = fs.readdirSync(reposPath, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const repoPath = path.join(reposPath, entry.name);
      const gitDir = path.join(repoPath, '.git');
      if (!fs.existsSync(gitDir)) continue;
      if (entry.name === 'sessions') continue;

      try {
        const currentBranch = execSync('git branch --show-current', {
          cwd: repoPath, encoding: 'utf-8', stdio: 'pipe',
        }).trim();

        const defaultBranch = ['main', 'master'].find(b => {
          try {
            execSync(`git rev-parse --verify ${b}`, { cwd: repoPath, stdio: 'pipe' });
            return true;
          } catch { return false; }
        }) || 'main';

        if (!currentBranch || currentBranch !== defaultBranch) {
          const state = currentBranch ? `'${currentBranch}'` : 'detached HEAD';
          console.warn(`[InvestigationSessionManager] ${entry.name} was on ${state}, resetting to '${defaultBranch}'`);
          execSync(`git checkout ${defaultBranch}`, { cwd: repoPath, encoding: 'utf-8', stdio: 'pipe' });
        }
      } catch (error) {
        console.error(`[InvestigationSessionManager] Failed to verify branch for ${entry.name}:`, error);
      }
    }
  }

  /**
   * Discover existing investigation worktrees
   */
  private async discoverExistingWorktrees(): Promise<void> {
    try {
      const output = execSync('git worktree list --porcelain', {
        cwd: this.config.mainRepoPath,
        encoding: 'utf-8',
      });

      const lines = output.split('\n');
      let currentPath = '';
      let currentBranch = '';

      for (const line of lines) {
        if (line.startsWith('worktree ')) {
          currentPath = line.replace('worktree ', '');
        } else if (line.startsWith('branch ')) {
          currentBranch = line.replace('branch refs/heads/', '');

          // Check if this is an investigation worktree
          if (currentBranch.startsWith(`${this.config.prefix}/`)) {
            const id = currentBranch.replace(`${this.config.prefix}/`, '');
            this.worktrees.set(id, {
              id,
              path: currentPath,
              branch: currentBranch,
              investigationId: null, // Unknown, mark as available
              createdAt: new Date(),
              lastUsedAt: new Date(),
              status: 'available',
            });
            console.log(`[InvestigationSessionManager] Discovered worktree: ${id}`);
          }
        }
      }
    } catch (error) {
      console.error('[InvestigationSessionManager] Error discovering worktrees:', error);
    }
  }

  /**
   * Get the investigation path (no worktree creation)
   * Investigations now run at /repos level with --session-id for isolation
   */
  async acquireForInvestigation(investigationId: string): Promise<Worktree> {
    console.log(`[InvestigationSessionManager] Investigation ${investigationId} will run at ${this.config.reposPath}`);

    // Return a "virtual" worktree pointing to /repos
    // No actual worktree is created - investigations share /repos
    const virtualWorktree: Worktree = {
      id: investigationId,
      path: this.config.reposPath,  // /repos - shared by all investigations
      branch: 'main',               // Investigations don't change branches
      investigationId,
      createdAt: new Date(),
      lastUsedAt: new Date(),
      status: 'in-use',
    };

    // Track it for status reporting (but no cleanup needed)
    this.worktrees.set(investigationId, virtualWorktree);

    return virtualWorktree;
  }

  /**
   * @deprecated Use acquireForInvestigation() instead
   * Legacy method that creates actual worktrees - kept for backward compatibility
   */
  async acquire(investigationId: string): Promise<Worktree> {
    // First, try to find an available worktree
    for (const [id, worktree] of this.worktrees) {
      if (worktree.status === 'available') {
        worktree.status = 'in-use';
        worktree.investigationId = investigationId;
        worktree.lastUsedAt = new Date();
        console.log(`[InvestigationSessionManager] Reusing worktree ${id} for investigation ${investigationId}`);
        return worktree;
      }
    }

    // Check if we can create a new one
    if (this.worktrees.size >= this.config.maxWorktrees) {
      throw new Error(`Maximum worktrees (${this.config.maxWorktrees}) reached. Try again later.`);
    }

    // Create a new worktree
    return this.createWorktree(investigationId);
  }

  /**
   * Create a new worktree
   */
  private async createWorktree(investigationId: string): Promise<Worktree> {
    const shortId = investigationId.substring(0, 8);
    const branchName = `${this.config.prefix}/${shortId}`;
    const worktreePath = path.join(
      this.config.worktreeBasePath,
      `live-api-${this.config.prefix}-${shortId}`
    );

    console.log(`[InvestigationSessionManager] Creating worktree at ${worktreePath}`);

    try {
      // Create the worktree with a new branch based on main
      execSync(
        `git worktree add "${worktreePath}" -b "${branchName}" main`,
        {
          cwd: this.config.mainRepoPath,
          encoding: 'utf-8',
          stdio: 'pipe',
        }
      );

      // Setup symlinks
      await this.setupSymlinks(worktreePath);

      const worktree: Worktree = {
        id: shortId,
        path: worktreePath,
        branch: branchName,
        investigationId,
        createdAt: new Date(),
        lastUsedAt: new Date(),
        status: 'in-use',
      };

      this.worktrees.set(shortId, worktree);
      console.log(`[InvestigationSessionManager] Created worktree ${shortId}`);

      return worktree;
    } catch (error) {
      console.error(`[InvestigationSessionManager] Failed to create worktree:`, error);
      throw error;
    }
  }

  /**
   * Resolve linked repos to their real paths (following symlinks)
   * This prevents symlink chains that confuse Claude's permission checking
   */
  private resolveLinkedRepos(
    mainRepo: string,
    repos: string[]
  ): Array<{ source: string; target: string }> {
    const results: Array<{ source: string; target: string }> = [];

    for (const repo of repos) {
      const sourcePath = path.join(mainRepo, repo);
      if (!fs.existsSync(sourcePath)) {
        continue;
      }

      try {
        // Resolve to the real path (follows all symlinks)
        const realPath = fs.realpathSync(sourcePath);
        results.push({ source: realPath, target: repo });
        console.log(`[InvestigationSessionManager] Resolved ${repo}: ${sourcePath} -> ${realPath}`);
      } catch (error) {
        // Fall back to the original path if realpath fails
        results.push({ source: sourcePath, target: repo });
        console.warn(`[InvestigationSessionManager] Could not resolve real path for ${repo}, using original`);
      }
    }

    return results;
  }

  /**
   * Setup symlinks for a worktree (matches scripts/create-worktree.sh pattern)
   */
  private async setupSymlinks(worktreePath: string): Promise<void> {
    const mainRepo = this.config.mainRepoPath;

    // Symlinks to create
    const symlinks: Array<{ source: string; target: string }> = [
      // Cursor/Claude config
      { source: path.join(mainRepo, '.cursor'), target: '.cursor' },
      { source: path.join(mainRepo, '.cursorrules'), target: '.cursorrules' },
      { source: path.join(mainRepo, '.cursorignore'), target: '.cursorignore' },

      // Secrets for database access
      { source: path.join(mainRepo, 'secrets.ejson'), target: 'secrets.ejson' },
      { source: path.join(mainRepo, 'secrets_collect.ejson'), target: 'secrets_collect.ejson' },
      { source: path.join(mainRepo, 'secrets.local.ejson'), target: 'secrets.local.ejson' },

      // Environment
      { source: path.join(mainRepo, '.envrc'), target: '.envrc' },

      // Linked repos (for code reference) - resolve real paths to avoid symlink chains
      // that confuse Claude's permission checking
      ...this.resolveLinkedRepos(mainRepo, [
        'back-office-go',
        'live-web',
        'live-os',
        'pwcc',
        'product-sync-service',
        'collect-web',
        'unified-seller-tools',
        'umbrella',
        'fanatics-live-ios',
        'fanatics-live-android',
        'sensu',
        'fanatics-botnet',
        'data-dbt-airflow',
      ]),
    ];

    for (const { source, target } of symlinks) {
      const targetPath = path.join(worktreePath, target);

      // Skip if source doesn't exist
      if (!fs.existsSync(source)) {
        console.log(`[InvestigationSessionManager] Skipping symlink (source not found): ${source}`);
        continue;
      }

      // Remove existing if present
      try {
        fs.unlinkSync(targetPath);
      } catch {
        // Ignore if doesn't exist
      }

      // Create symlink
      try {
        fs.symlinkSync(source, targetPath);
        console.log(`[InvestigationSessionManager] Created symlink: ${target}`);
      } catch (error) {
        console.error(`[InvestigationSessionManager] Failed to create symlink ${target}:`, error);
      }
    }
  }

  /**
   * Release a worktree (mark as available or remove if virtual)
   */
  async release(worktreeId: string): Promise<void> {
    const worktree = this.worktrees.get(worktreeId);
    if (!worktree) {
      console.warn(`[InvestigationSessionManager] Worktree ${worktreeId} not found`);
      return;
    }

    // Virtual worktrees (investigations at /repos) just get removed from tracking
    if (worktree.path === this.config.reposPath) {
      this.worktrees.delete(worktreeId);
      console.log(`[InvestigationSessionManager] Released virtual worktree ${worktreeId}`);
      return;
    }

    // Real worktrees get marked as available for reuse
    worktree.status = 'available';
    worktree.investigationId = null;
    worktree.lastUsedAt = new Date();

    console.log(`[InvestigationSessionManager] Released worktree ${worktreeId}`);
  }

  /**
   * Remove a worktree completely
   */
  async remove(worktreeId: string): Promise<void> {
    const worktree = this.worktrees.get(worktreeId);
    if (!worktree) return;

    worktree.status = 'cleaning';

    try {
      // Remove git worktree
      execSync(`git worktree remove "${worktree.path}" --force`, {
        cwd: this.config.mainRepoPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      // Delete the branch
      execSync(`git branch -D "${worktree.branch}"`, {
        cwd: this.config.mainRepoPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      this.worktrees.delete(worktreeId);
      console.log(`[InvestigationSessionManager] Removed worktree ${worktreeId}`);
    } catch (error) {
      console.error(`[InvestigationSessionManager] Failed to remove worktree ${worktreeId}:`, error);
      // Still remove from our tracking
      this.worktrees.delete(worktreeId);
    }
  }

  /**
   * Start cleanup interval for idle worktrees
   */
  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(async () => {
      const now = Date.now();

      for (const [id, worktree] of this.worktrees) {
        if (worktree.status === 'available') {
          const idleTime = now - worktree.lastUsedAt.getTime();
          if (idleTime > this.config.idleTimeoutMs) {
            console.log(`[InvestigationSessionManager] Cleaning up idle worktree ${id}`);
            await this.remove(id);
          }
        }
      }
    }, 60000); // Check every minute
  }

  /**
   * Get worktree by investigation ID
   */
  getByInvestigationId(investigationId: string): Worktree | undefined {
    for (const worktree of this.worktrees.values()) {
      if (worktree.investigationId === investigationId) {
        return worktree;
      }
    }
    return undefined;
  }

  /**
   * Get status summary
   */
  getStatus(): {
    total: number;
    available: number;
    inUse: number;
    maxWorktrees: number;
  } {
    let available = 0;
    let inUse = 0;

    for (const worktree of this.worktrees.values()) {
      if (worktree.status === 'available') available++;
      else if (worktree.status === 'in-use') inUse++;
    }

    return {
      total: this.worktrees.size,
      available,
      inUse,
      maxWorktrees: this.config.maxWorktrees,
    };
  }

  /**
   * Create a worktree for the plans repo
   * Used to isolate plan creation for concurrent investigations
   *
   * @param investigationId - The investigation ID to associate with this plans worktree
   * @param branch - Optional branch to check out (for reusing an existing plan). If provided, the worktree is created from origin/<branch> instead of origin/main.
   * @returns The path to the plans worktree
   */
  async createPlansWorktree(investigationId: string, branch?: string): Promise<string> {
    const shortId = investigationId.substring(0, 8);
    const plansMainPath = path.join(this.config.reposPath, 'plans');
    const plansWorktreePath = path.join(this.config.worktreeBasePath, 'sessions', `plans-${shortId}`);

    // Check if plans repo exists
    if (!fs.existsSync(plansMainPath)) {
      throw new Error(`Plans repo not found at ${plansMainPath}`);
    }

    // Sanitize branch name to prevent command injection (semgrep: detect-child-process)
    if (branch && !/^[\w\-./]+$/.test(branch)) {
      throw new Error(`Invalid branch name: ${branch}`);
    }

    const ref = branch ? `origin/${branch}` : 'origin/main';

    try {
      // Fetch latest from origin — use token-authenticated URL to avoid credential helper issues
      const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      if (ghToken) {
        execSync(`git fetch https://x-access-token:${ghToken}@github.com/fanatics-live/plans.git`, {
          cwd: plansMainPath,
          encoding: 'utf-8',
          stdio: 'pipe',
        });
      } else {
        console.warn(`[InvestigationSessionManager] No GITHUB_TOKEN available, trying unauthenticated fetch`);
        execSync('git fetch origin', {
          cwd: plansMainPath,
          encoding: 'utf-8',
          stdio: 'pipe',
        });
      }

      // Check if worktree already exists
      if (fs.existsSync(plansWorktreePath)) {
        if (branch) {
          console.log(`[InvestigationSessionManager] Updating existing plans worktree to ${ref}`);
          execFileSync('git', ['fetch', 'origin'], {
            cwd: plansWorktreePath,
            encoding: 'utf-8',
            stdio: 'pipe',
          });
          execFileSync('git', ['reset', '--hard', ref], {
            cwd: plansWorktreePath,
            encoding: 'utf-8',
            stdio: 'pipe',
          });
        } else {
          console.log(`[InvestigationSessionManager] Plans worktree already exists: ${plansWorktreePath}`);
        }
        return plansWorktreePath;
      }

      console.log(`[InvestigationSessionManager] Creating plans worktree at ${plansWorktreePath} from ${ref}`);

      execFileSync('git', ['worktree', 'add', plansWorktreePath, ref, '--detach'], {
        cwd: plansMainPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      console.log(`[InvestigationSessionManager] Created plans worktree: ${plansWorktreePath}`);
      return plansWorktreePath;
    } catch (error) {
      console.error(`[InvestigationSessionManager] Failed to create plans worktree:`, error);
      throw error;
    }
  }

  /**
   * Remove a plans worktree
   */
  async removePlansWorktree(investigationId: string): Promise<void> {
    const shortId = investigationId.substring(0, 8);
    const plansMainPath = path.join(this.config.reposPath, 'plans');
    const plansWorktreePath = path.join(this.config.worktreeBasePath, 'sessions', `plans-${shortId}`);

    if (!fs.existsSync(plansWorktreePath)) {
      console.log(`[InvestigationSessionManager] Plans worktree not found: ${plansWorktreePath}`);
      return;
    }

    try {
      execSync(`git worktree remove "${plansWorktreePath}" --force`, {
        cwd: plansMainPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      console.log(`[InvestigationSessionManager] Removed plans worktree: ${plansWorktreePath}`);
    } catch (error) {
      console.error(`[InvestigationSessionManager] Failed to remove plans worktree:`, error);
    }
  }

  /**
   * Shutdown cleanup
   */
  async shutdown(): Promise<void> {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }
    console.log('[InvestigationSessionManager] Shutdown complete');
  }
}
