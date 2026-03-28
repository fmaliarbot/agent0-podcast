/**
 * Git Sync Module
 *
 * Handles git operations for memory persistence.
 * Commits and pushes memory changes to a remote git repository.
 */

import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

// =============================================================================
// Types
// =============================================================================

export interface GitSyncOptions {
  /** Path to the git repository (e.g., /memory) */
  repoPath: string;
  /** Prefix for commit messages (e.g., "[slack]") */
  commitPrefix?: string;
  /** Git author name */
  authorName?: string;
  /** Git author email */
  authorEmail?: string;
  /** Remote name (default: "origin") */
  remote?: string;
  /** Branch name (default: "main") */
  branch?: string;
  /** Maximum retries for push conflicts */
  maxRetries?: number;
}

export interface GitSyncResult {
  success: boolean;
  message: string;
  hasChanges: boolean;
  commitHash?: string;
  error?: string;
}

// =============================================================================
// GitSync Class
// =============================================================================

export class GitSync {
  private repoPath: string;
  private commitPrefix: string;
  private authorName: string;
  private authorEmail: string;
  private remote: string;
  private branch: string;
  private maxRetries: number;

  constructor(options: GitSyncOptions) {
    this.repoPath = options.repoPath;
    this.commitPrefix = options.commitPrefix || '[memory]';
    this.authorName = options.authorName || process.env.GIT_AUTHOR_NAME || 'agent0-memory-service';
    this.authorEmail = options.authorEmail || process.env.GIT_AUTHOR_EMAIL || 'agent0@fanatics.com';
    this.remote = options.remote || 'origin';
    this.branch = options.branch || 'main';
    this.maxRetries = options.maxRetries || 3;
  }

  /**
   * Execute a git command in the repo directory.
   *
   * Injects GITHUB_TOKEN/GH_TOKEN as a credential helper so git operations
   * authenticate using the current (possibly refreshed) token rather than
   * a stale token baked into the remote URL at clone time.
   */
  private async git(command: string): Promise<{ stdout: string; stderr: string }> {
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    const credentialHelper = token
      ? `-c credential.helper="!f() { echo username=x-access-token; echo password=${token}; }; f"`
      : '';
    const fullCommand = `git -C "${this.repoPath}" ${credentialHelper} ${command}`;
    return execAsync(fullCommand, {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: this.authorName,
        GIT_AUTHOR_EMAIL: this.authorEmail,
        GIT_COMMITTER_NAME: this.authorName,
        GIT_COMMITTER_EMAIL: this.authorEmail,
        GIT_TERMINAL_PROMPT: '0',
      },
    });
  }

  /**
   * Check if the repo has uncommitted changes
   */
  async hasChanges(): Promise<boolean> {
    try {
      const { stdout } = await this.git('status --porcelain');
      return stdout.trim().length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Check if the directory is a git repository
   */
  async isGitRepo(): Promise<boolean> {
    try {
      await this.git('rev-parse --git-dir');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Stage all changes, commit, and push to remote
   */
  async commitAndPush(message: string): Promise<GitSyncResult> {
    try {
      // Check if this is a git repo
      const isRepo = await this.isGitRepo();
      if (!isRepo) {
        return {
          success: false,
          message: 'Not a git repository',
          hasChanges: false,
          error: 'MEMORY_PATH is not a git repository. Git sync disabled.',
        };
      }

      // Check for changes
      const hasChanges = await this.hasChanges();
      if (!hasChanges) {
        return {
          success: true,
          message: 'No changes to commit',
          hasChanges: false,
        };
      }

      // Stage all changes
      await this.git('add -A');

      // Commit with prefix
      const commitMessage = `${this.commitPrefix} ${message}`;
      const { stdout: commitOutput } = await this.git(`commit -m "${commitMessage.replace(/"/g, '\\"')}"`);

      // Extract commit hash from output
      const hashMatch = commitOutput.match(/\[[\w\-/]+ ([a-f0-9]+)\]/);
      const commitHash = hashMatch ? hashMatch[1] : undefined;

      // Push with retry on conflict
      let pushSuccess = false;
      let lastError: string | undefined;

      for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
        try {
          await this.git(`push ${this.remote} ${this.branch}`);
          pushSuccess = true;
          break;
        } catch (err) {
          lastError = (err as Error).message;

          // If conflict, pull and retry
          if (lastError.includes('rejected') || lastError.includes('non-fast-forward')) {
            console.warn(`[GitSync] Push rejected (attempt ${attempt}/${this.maxRetries}), pulling and retrying...`);
            try {
              await this.pull();
            } catch (pullErr) {
              console.error(`[GitSync] Pull failed: ${(pullErr as Error).message}`);
            }
          } else {
            // Other error, don't retry
            break;
          }
        }
      }

      if (!pushSuccess) {
        return {
          success: false,
          message: `Commit created but push failed after ${this.maxRetries} attempts`,
          hasChanges: true,
          commitHash,
          error: lastError,
        };
      }

      return {
        success: true,
        message: `Committed and pushed: ${commitMessage}`,
        hasChanges: true,
        commitHash,
      };
    } catch (err) {
      return {
        success: false,
        message: 'Git operation failed',
        hasChanges: false,
        error: (err as Error).message,
      };
    }
  }

  /**
   * Pull latest changes from remote
   */
  async pull(): Promise<GitSyncResult> {
    try {
      const isRepo = await this.isGitRepo();
      if (!isRepo) {
        return {
          success: false,
          message: 'Not a git repository',
          hasChanges: false,
          error: 'MEMORY_PATH is not a git repository',
        };
      }

      await this.git(`pull --rebase ${this.remote} ${this.branch}`);

      return {
        success: true,
        message: 'Pulled latest changes',
        hasChanges: false,
      };
    } catch (err) {
      return {
        success: false,
        message: 'Pull failed',
        hasChanges: false,
        error: (err as Error).message,
      };
    }
  }

  /**
   * Get the current commit hash
   */
  async getCurrentCommit(): Promise<string | undefined> {
    try {
      const { stdout } = await this.git('rev-parse HEAD');
      return stdout.trim();
    } catch {
      return undefined;
    }
  }

  /**
   * Get the remote URL
   */
  async getRemoteUrl(): Promise<string | undefined> {
    try {
      const { stdout } = await this.git(`remote get-url ${this.remote}`);
      return stdout.trim();
    } catch {
      return undefined;
    }
  }
}

// =============================================================================
// Factory Function
// =============================================================================

/**
 * Create a GitSync instance for the memory service
 * Returns undefined if git sync is disabled
 */
export function createMemoryGitSync(memoryPath: string): GitSync | undefined {
  const enabled = process.env.MEMORY_GIT_ENABLED !== 'false';
  if (!enabled) {
    return undefined;
  }

  return new GitSync({
    repoPath: memoryPath,
    commitPrefix: '[slack]',
    authorName: process.env.GIT_AUTHOR_NAME || 'agent0-memory-service',
    authorEmail: process.env.GIT_AUTHOR_EMAIL || 'agent0@fanatics.com',
  });
}
