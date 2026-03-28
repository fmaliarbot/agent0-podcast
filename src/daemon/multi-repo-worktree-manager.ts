/**
 * Multi-Repo Worktree Manager
 *
 * Manages git worktrees across multiple repositories for code changes.
 * Supports parallel code change sessions with proper branch naming.
 *
 * Worktree directory naming: {repo}-coding-{shortId}
 * E.g., live-api-coding-abc12345
 *
 * Branch naming convention: agent0/{ticket-identifier}-{slug}
 * E.g., agent0/irb-123-fix-auth-bug
 */

import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  generateCodingWorktreeName,
  parseWorktreeName,
  extractShortId,
  type AppContext,
  type InvestigationMetadata,
  type CodingSessionMetadata,
  type ChildAgentStatus,
} from '../nats/types';

// Supported repositories (aliased from AppContext for clarity)
export type RepoName = 'live-api' | 'live-web' | 'collect-web' | 'unified-seller-tools' | 'data-dbt-airflow' | 'live-os' | 'back-office-go' | 'pwcc' | 'infra' | 'agent0' | 'product-sync-service' | 'umbrella' | 'fanatics-live-ios' | 'fanatics-live-android' | 'sensu' | 'fanatics-botnet' | 'agentskills';

export interface RepoConfig {
  name: RepoName;
  mainPath: string;           // Path to main repo checkout
  language: 'elixir' | 'typescript' | 'go' | 'swift' | 'kotlin' | 'python';
  defaultBranch: string;      // Usually 'main' or 'master'
}

export interface MultiRepoWorktreeConfig {
  repos: RepoConfig[];
  worktreeBasePath: string;   // Base directory for sessions (/repos/sessions)
  maxWorktreesPerRepo: number;
  idleTimeoutMs: number;
}

export interface CodeChangeWorktree {
  id: string;                  // Unique ID for this worktree (coding session ID)
  repo: RepoName;
  path: string;                // Filesystem path: /repos/sessions/{repo}-coding-{shortId}
  branch: string;              // Branch name (e.g., agent0/irb-123-fix-auth)
  ticketIdentifier: string;    // e.g., "IRB-123"
  sessionId: string;           // Coding session ID (coding-{uuid})
  parentSessionId: string;     // Parent coordinator's session ID (coord-{uuid})
  provider: 'claude' | 'codex';  // Which CLI provider
  providerSessionId?: string;  // CLI's session ID (for --resume)
  createdAt: Date;
  lastUsedAt: Date;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cleaning';
  prUrl?: string;              // PR URL if created
}

export interface CodeChangeWorktreeSet {
  coordinatorSessionId: string;       // Coordinator session ID (coord-{uuid})
  ticketIdentifier: string;
  slug: string;
  worktrees: Map<RepoName, CodeChangeWorktree>;
  createdAt: Date;
}

// Get repos base path from environment or default
const REPOS_BASE_PATH = process.env.REPOS_PATH || '/Users/mleung/dev';

// Default repo configurations
const DEFAULT_REPO_CONFIGS: RepoConfig[] = [
  {
    name: 'live-api',
    mainPath: `${REPOS_BASE_PATH}/live-api`,
    language: 'elixir',
    defaultBranch: 'main',
  },
  {
    name: 'live-web',
    mainPath: `${REPOS_BASE_PATH}/live-web`,
    language: 'typescript',
    defaultBranch: 'main',
  },
  {
    name: 'collect-web',
    mainPath: `${REPOS_BASE_PATH}/collect-web`,
    language: 'typescript',
    defaultBranch: 'main',
  },
  {
    name: 'unified-seller-tools',
    mainPath: `${REPOS_BASE_PATH}/unified-seller-tools`,
    language: 'typescript',
    defaultBranch: 'main',
  },
  {
    name: 'live-os',
    mainPath: `${REPOS_BASE_PATH}/live-os`,
    language: 'typescript',
    defaultBranch: 'main',
  },
  {
    name: 'back-office-go',
    mainPath: `${REPOS_BASE_PATH}/back-office-go`,
    language: 'go',
    defaultBranch: 'main',
  },
  {
    name: 'pwcc',
    mainPath: `${REPOS_BASE_PATH}/pwcc`,
    language: 'typescript',
    defaultBranch: 'main',
  },
  {
    name: 'product-sync-service',
    mainPath: `${REPOS_BASE_PATH}/product-sync-service`,
    language: 'typescript',
    defaultBranch: 'main',
  },
  {
    name: 'umbrella',
    mainPath: `${REPOS_BASE_PATH}/umbrella`,
    language: 'elixir',
    defaultBranch: 'main',
  },
  {
    name: 'fanatics-live-ios',
    mainPath: `${REPOS_BASE_PATH}/fanatics-live-ios`,
    language: 'swift',
    defaultBranch: 'development',
  },
  {
    name: 'fanatics-live-android',
    mainPath: `${REPOS_BASE_PATH}/fanatics-live-android`,
    language: 'kotlin',
    defaultBranch: 'development',
  },
  {
    name: 'sensu',
    mainPath: `${REPOS_BASE_PATH}/sensu`,
    language: 'typescript',
    defaultBranch: 'main',
  },
  {
    name: 'fanatics-botnet',
    mainPath: `${REPOS_BASE_PATH}/fanatics-botnet`,
    language: 'typescript',
    defaultBranch: 'main',
  },
  {
    name: 'data-dbt-airflow',
    mainPath: `${REPOS_BASE_PATH}/data-dbt-airflow`,
    language: 'python',
    defaultBranch: 'main',
  },
  {
    name: 'agentskills',
    mainPath: `${REPOS_BASE_PATH}/agentskills`,
    language: 'typescript',
    defaultBranch: 'main',
  },
];

export class MultiRepoWorktreeManager {
  private config: MultiRepoWorktreeConfig;
  private repoConfigs: Map<RepoName, RepoConfig> = new Map();
  private worktreeSets: Map<string, CodeChangeWorktreeSet> = new Map(); // coordinatorSessionId -> set
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(config?: Partial<MultiRepoWorktreeConfig>) {
    const reposBasePath = config?.worktreeBasePath || process.env.REPOS_PATH || REPOS_BASE_PATH;
    this.config = {
      repos: config?.repos || DEFAULT_REPO_CONFIGS,
      // Sessions go in /repos/sessions subdirectory (flat structure)
      worktreeBasePath: path.join(reposBasePath, 'sessions'),
      maxWorktreesPerRepo: config?.maxWorktreesPerRepo || 5,
      idleTimeoutMs: config?.idleTimeoutMs || 24 * 60 * 60 * 1000, // 24 hours for code changes
    };

    // Index repo configs
    for (const repo of this.config.repos) {
      this.repoConfigs.set(repo.name, repo);
    }
  }

  /**
   * Initialize the manager
   */
  async initialize(): Promise<void> {
    console.log('[MultiRepoWorktreeManager] Initializing...');
    console.log(`[MultiRepoWorktreeManager] Worktrees directory: ${this.config.worktreeBasePath}`);

    // Ensure worktrees directory exists
    if (!fs.existsSync(this.config.worktreeBasePath)) {
      fs.mkdirSync(this.config.worktreeBasePath, { recursive: true });
      console.log(`[MultiRepoWorktreeManager] Created worktrees directory`);
    }

    // Verify all repos exist
    for (const repo of this.config.repos) {
      if (!fs.existsSync(repo.mainPath)) {
        console.warn(`[MultiRepoWorktreeManager] Repo not found: ${repo.mainPath}`);
      } else {
        console.log(`[MultiRepoWorktreeManager] Found repo: ${repo.name} at ${repo.mainPath}`);
      }
    }

    // Recover state from existing worktree directories
    await this.recoverStateFromWorktrees();

    // Start cleanup interval
    this.startCleanupInterval();

    console.log(`[MultiRepoWorktreeManager] Initialized with ${this.worktreeSets.size} active sessions`);
  }

  /**
   * Ensure all repos at /repos level are on their default branch.
   * Investigations run from /repos with read-only intent, but the Claude CLI
   * agent has unrestricted Bash access and may checkout other branches.
   * Call this before starting each investigation to guarantee clean state.
   */
  async ensureReposOnDefaultBranch(): Promise<void> {
    for (const repo of this.config.repos) {
      if (!fs.existsSync(repo.mainPath)) continue;
      try {
        const currentBranch = execSync('git branch --show-current', {
          cwd: repo.mainPath,
          encoding: 'utf-8',
          stdio: 'pipe',
        }).trim();

        if (!currentBranch || currentBranch !== repo.defaultBranch) {
          const state = currentBranch ? `'${currentBranch}'` : 'detached HEAD';
          console.warn(`[MultiRepoWorktreeManager] ${repo.name} was on ${state}, resetting to '${repo.defaultBranch}'`);
          execSync(`git checkout ${repo.defaultBranch}`, {
            cwd: repo.mainPath,
            encoding: 'utf-8',
            stdio: 'pipe',
          });
        }
      } catch (error) {
        console.error(`[MultiRepoWorktreeManager] Failed to verify branch for ${repo.name}:`, error);
      }
    }
  }

  /**
   * Recover state from existing worktree directories
   * Scans /repos/sessions/ and parses directory names to rebuild session state
   * Reads .agent0.json metadata files if available for richer state recovery
   */
  private async recoverStateFromWorktrees(): Promise<void> {
    if (!fs.existsSync(this.config.worktreeBasePath)) return;

    const dirs = fs.readdirSync(this.config.worktreeBasePath);

    for (const dir of dirs) {
      const worktreePath = path.join(this.config.worktreeBasePath, dir);

      // Verify it's a directory
      const stat = fs.statSync(worktreePath);
      if (!stat.isDirectory()) continue;

      // Try to read .agent0.json metadata first
      const metadataPath = path.join(worktreePath, '.agent0.json');
      let metadata: any = null;
      if (fs.existsSync(metadataPath)) {
        try {
          metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'));
          console.log(`[MultiRepoWorktreeManager] Found metadata for ${dir}: type=${metadata.type}`);
        } catch (e) {
          console.warn(`[MultiRepoWorktreeManager] Failed to parse metadata for ${dir}:`, e);
        }
      }

      // Fall back to parsing directory name if no metadata
      const parsed = parseWorktreeName(dir);
      if (!parsed && !metadata) {
        console.log(`[MultiRepoWorktreeManager] Skipping non-matching directory: ${dir}`);
        continue;
      }

      // Use metadata if available, otherwise use parsed directory name
      const repo = metadata?.repo || parsed?.repo;
      // For new coding sessions: use sessionId from metadata
      // For legacy: fall back to coordinatorSessionId or parsed sessionId
      const codingSessionId = metadata?.sessionId || parsed?.sessionId;
      // Get parent coordinator ID from metadata
      const parentSessionId = metadata?.parentSessionId || metadata?.coordinatorSessionId || '';

      if (!repo || !codingSessionId || !parentSessionId) {
        console.log(`[MultiRepoWorktreeManager] Skipping directory with incomplete info: ${dir}`);
        continue;
      }

      // Get or create session set (grouped by coordinator/parent)
      if (!this.worktreeSets.has(parentSessionId)) {
        this.worktreeSets.set(parentSessionId, {
          coordinatorSessionId: parentSessionId,
          ticketIdentifier: metadata?.ticketIdentifier || 'recovered',
          slug: 'recovered',
          worktrees: new Map(),
          createdAt: metadata?.createdAt ? new Date(metadata.createdAt) : stat.birthtime,
        });
      }

      // Try to get branch name from metadata or worktree
      let branch = metadata?.branch || 'unknown';
      if (branch === 'unknown') {
        try {
          branch = execSync('git rev-parse --abbrev-ref HEAD', {
            cwd: worktreePath,
            encoding: 'utf-8',
          }).trim();
        } catch {
          // Ignore errors
        }
      }

      const worktree: CodeChangeWorktree = {
        id: codingSessionId,
        repo: repo as RepoName,
        path: worktreePath,
        branch,
        ticketIdentifier: metadata?.ticketIdentifier || 'recovered',
        sessionId: codingSessionId,
        parentSessionId,
        provider: metadata?.provider || 'claude',
        providerSessionId: metadata?.providerSessionId,
        createdAt: metadata?.createdAt ? new Date(metadata.createdAt) : stat.birthtime,
        lastUsedAt: metadata?.lastUsedAt ? new Date(metadata.lastUsedAt) : stat.mtime,
        status: metadata?.status || 'pending',
        prUrl: metadata?.prUrl,
      };

      this.worktreeSets.get(parentSessionId)!.worktrees.set(repo as RepoName, worktree);
      console.log(`[MultiRepoWorktreeManager] Recovered worktree: ${dir} (coding=${codingSessionId}, coordinator=${parentSessionId})`);
    }
  }

  /**
   * Create worktrees for specified repos for a code change
   *
   * @param coordinatorSessionId - Coordinator session ID (coord-{uuid})
   * @param ticketIdentifier - Linear ticket identifier (e.g., "IRB-123")
   * @param slug - URL-safe slug for branch naming
   * @param repos - List of repos to create worktrees for
   * @param codingSessionIds - Optional: Map of repo name to coding session ID. If not provided, IDs are auto-generated.
   * @param plansWorktreePath - Optional path to plans worktree to symlink in all worktrees
   * @param botId - Optional Slack bot ID that owns this session (for routing responses)
   * @param providers - Optional: Map of repo name to provider ('claude' | 'codex'). Defaults to 'claude'.
   */
  async createWorktreeSet(params: {
    coordinatorSessionId: string;
    ticketIdentifier: string;
    slug: string;
    repos: RepoName[];
    codingSessionIds?: Map<RepoName, string>;
    plansWorktreePath?: string;
    botId?: string;
    providers?: Map<RepoName, 'claude' | 'codex'>;
  }): Promise<CodeChangeWorktreeSet> {
    const { coordinatorSessionId, ticketIdentifier, slug, repos, codingSessionIds, plansWorktreePath, botId, providers } = params;
    // Branch name will be generated per-worktree with provider suffix for multi-model
    const worktreeSet: CodeChangeWorktreeSet = {
      coordinatorSessionId,
      ticketIdentifier,
      slug,
      worktrees: new Map(),
      createdAt: new Date(),
    };

    console.log(`[MultiRepoWorktreeManager] Creating worktree set for coordinator ${coordinatorSessionId}: ${repos.join(', ')}`);

    // Create worktrees for each repo
    const createPromises = repos.map(async (repoName) => {
      // Use provided coding session ID if available, otherwise generate one
      const codingSessionId = codingSessionIds?.get(repoName) || `coding-${crypto.randomUUID().substring(0, 8)}`;
      const provider = providers?.get(repoName) || 'claude';
      // Generate branch name with provider suffix for multi-model uniqueness
      const branchName = this.generateBranchName(ticketIdentifier, slug, provider);

      try {
        const worktree = await this.createWorktree({
          repoName,
          coordinatorSessionId,
          codingSessionId,
          ticketIdentifier,
          branchName,
          provider,
          plansWorktreePath,
          botId,
        });
        worktreeSet.worktrees.set(repoName, worktree);
        return { repo: repoName, success: true };
      } catch (error) {
        console.error(`[MultiRepoWorktreeManager] Failed to create worktree for ${repoName}:`, error);
        return { repo: repoName, success: false, error };
      }
    });

    const results = await Promise.all(createPromises);
    const failed = results.filter((r) => !r.success);

    if (failed.length > 0) {
      console.warn(`[MultiRepoWorktreeManager] Some worktrees failed to create: ${failed.map((f) => f.repo).join(', ')}`);
    }

    this.worktreeSets.set(coordinatorSessionId, worktreeSet);
    return worktreeSet;
  }

  /**
   * Create a single worktree for a repo (convenience method for single-agent scenarios)
   *
   * @param coordinatorSessionId - Coordinator session ID (coord-{uuid})
   * @param codingSessionId - Unique coding session ID (coding-{uuid})
   * @param repo - Repository name
   * @param ticketIdentifier - Linear ticket identifier (e.g., "IRB-123")
   * @param slug - URL-safe slug for branch naming
   * @param provider - CLI provider ('claude' | 'codex')
   * @param plansWorktreePath - Optional path to plans worktree to symlink
   */
  async createSingleWorktree(params: {
    coordinatorSessionId: string;
    codingSessionId: string;
    repo: RepoName;
    ticketIdentifier: string;
    slug: string;
    provider?: 'claude' | 'codex';
    plansWorktreePath?: string;
  }): Promise<CodeChangeWorktree> {
    const { coordinatorSessionId, codingSessionId, repo, ticketIdentifier, slug, provider = 'claude', plansWorktreePath } = params;
    const branchName = this.generateBranchName(ticketIdentifier, slug);
    const worktree = await this.createWorktree({
      repoName: repo,
      coordinatorSessionId,
      codingSessionId,
      ticketIdentifier,
      branchName,
      provider,
      plansWorktreePath,
    });

    // Create or update worktree set
    let set = this.worktreeSets.get(coordinatorSessionId);
    if (!set) {
      set = {
        coordinatorSessionId,
        ticketIdentifier,
        slug,
        worktrees: new Map(),
        createdAt: new Date(),
      };
      this.worktreeSets.set(coordinatorSessionId, set);
    }
    set.worktrees.set(repo, worktree);

    return worktree;
  }

  /**
   * Create a single worktree for a repo
   * Path format: /repos/sessions/{repo}-coding-{shortId}/
   *
   * @param repoName - Repository name
   * @param coordinatorSessionId - Parent coordinator's session ID
   * @param codingSessionId - Unique coding session ID for this worktree
   * @param ticketIdentifier - Linear ticket identifier
   * @param branchName - Git branch name
   * @param provider - CLI provider ('claude' | 'codex')
   * @param plansWorktreePath - Optional path to plans worktree to symlink
   * @param botId - Optional Slack bot ID
   */
  private async createWorktree(params: {
    repoName: RepoName;
    coordinatorSessionId: string;
    codingSessionId: string;
    ticketIdentifier: string;
    branchName: string;
    provider: 'claude' | 'codex';
    plansWorktreePath?: string;
    botId?: string;
  }): Promise<CodeChangeWorktree> {
    const { repoName, coordinatorSessionId, codingSessionId, ticketIdentifier, branchName, provider, plansWorktreePath, botId } = params;
    const repoConfig = this.repoConfigs.get(repoName);
    if (!repoConfig) {
      throw new Error(`Unknown repo: ${repoName}`);
    }

    if (!fs.existsSync(repoConfig.mainPath)) {
      throw new Error(`Repo not found: ${repoConfig.mainPath}`);
    }

    // Generate worktree directory name: {repo}-coding-{shortId}
    const worktreeDirName = generateCodingWorktreeName(repoName, codingSessionId);
    const worktreePath = path.join(this.config.worktreeBasePath, worktreeDirName);

    console.log(`[MultiRepoWorktreeManager] Creating worktree for ${repoName} at ${worktreePath}`);

    // Clean up any existing worktree at this path
    await this.cleanupWorktreePath(repoConfig.mainPath, worktreePath, branchName);

    // Use our own script at /app/scripts/create-coding-worktree.sh
    // It handles: git worktree add, sourcing .worktree.config.local, symlinks, copies
    const scriptPath = path.join(__dirname, '../../scripts/create-coding-worktree.sh');
    const extraArgs: string[] = [];
    if (plansWorktreePath) {
      extraArgs.push(`plans:${plansWorktreePath}`);
    }

    console.log(`[MultiRepoWorktreeManager] Creating worktree: ${branchName} from ${repoConfig.defaultBranch}`);
    execSync(
      [
        `bash "${scriptPath}"`,
        `"${branchName}"`,
        `"${repoConfig.defaultBranch}"`,
        `"${worktreePath}"`,
        `"${repoConfig.mainPath}"`,
        ...extraArgs.map(a => `"${a}"`),
      ].join(' '),
      {
        cwd: repoConfig.mainPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      }
    );

    const worktree: CodeChangeWorktree = {
      id: codingSessionId,
      repo: repoName,
      path: worktreePath,
      branch: branchName,
      ticketIdentifier,
      sessionId: codingSessionId,
      parentSessionId: coordinatorSessionId,
      provider,
      // For Claude, providerSessionId = sessionId (we pass --session-id)
      // For Codex, it will be captured from CLI output and updated later
      providerSessionId: provider === 'claude' ? codingSessionId : undefined,
      createdAt: new Date(),
      lastUsedAt: new Date(),
      status: 'pending',
    };

    // Write .agent0.json metadata file with new CodingSessionMetadata format
    const shortId = extractShortId(codingSessionId);
    const metadata: CodingSessionMetadata = {
      type: 'coding',
      sessionId: codingSessionId,
      shortId,
      parentSessionId: coordinatorSessionId,
      provider,
      providerSessionId: provider === 'claude' ? codingSessionId : '',  // Updated later for Codex
      repo: repoName,
      branch: branchName,
      status: 'pending',
      botId,  // Persist for routing followup responses back to correct Slack bot
      slackChannel: '',     // Set when thread is created
      slackThreadTs: '',    // Set when thread is created
      originalChannel: '',  // Set from coordinator context
      originalThreadTs: '', // Set from coordinator context
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(worktreePath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    console.log(`[MultiRepoWorktreeManager] Created worktree: ${worktreeDirName}`);
    return worktree;
  }

  /**
   * Clean up an existing worktree path
   */
  private async cleanupWorktreePath(
    mainRepoPath: string,
    worktreePath: string,
    branchName: string
  ): Promise<void> {
    // Remove existing worktree if present
    if (fs.existsSync(worktreePath)) {
      try {
        execSync(`git worktree remove "${worktreePath}" --force`, {
          cwd: mainRepoPath,
          encoding: 'utf-8',
          stdio: 'pipe',
        });
      } catch {
        // Worktree not tracked, just remove directory
        fs.rmSync(worktreePath, { recursive: true, force: true });
      }
      console.log(`[MultiRepoWorktreeManager] Removed existing worktree directory`);
    }

    // Delete the branch if it exists
    try {
      execSync(`git branch -D "${branchName}"`, {
        cwd: mainRepoPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      console.log(`[MultiRepoWorktreeManager] Deleted existing branch: ${branchName}`);
    } catch {
      // Branch doesn't exist, which is fine
    }
  }

  /**
   * Generate branch name from ticket, slug, and optional provider
   * For multi-model, includes provider suffix to ensure unique branches
   */
  private generateBranchName(ticketIdentifier: string, slug: string, provider?: string): string {
    const ticketLower = ticketIdentifier.toLowerCase();

    let safeSlug = slug
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    // Strip leading ticket identifier from slug to avoid duplication
    // e.g. slug "ios-3864-fix-crash" with ticket "IOS-3864" → "fix-crash"
    if (safeSlug.startsWith(ticketLower)) {
      safeSlug = safeSlug.substring(ticketLower.length).replace(/^-+/, '');
    }

    safeSlug = safeSlug.substring(0, 50);

    // Add provider suffix for multi-model (when provider is not 'claude' which is the default)
    const providerSuffix = provider && provider !== 'claude' ? `-${provider}` : '';

    const suffix = safeSlug ? `-${safeSlug}` : '';
    return `agent0/${ticketLower}${suffix}${providerSuffix}`;
  }

  /**
   * Get worktree set by coordinator ID
   */
  getWorktreeSet(coordinatorSessionId: string): CodeChangeWorktreeSet | undefined {
    return this.worktreeSets.get(coordinatorSessionId);
  }

  /**
   * Get specific worktree for a repo under a coordinator
   */
  getWorktree(coordinatorSessionId: string, repo: RepoName): CodeChangeWorktree | undefined {
    const set = this.worktreeSets.get(coordinatorSessionId);
    return set?.worktrees.get(repo);
  }

  /**
   * Get worktree by coding session ID (searches across all coordinators)
   */
  getWorktreeByCodingSessionId(codingSessionId: string): CodeChangeWorktree | undefined {
    for (const set of this.worktreeSets.values()) {
      for (const worktree of set.worktrees.values()) {
        if (worktree.sessionId === codingSessionId) {
          return worktree;
        }
      }
    }
    return undefined;
  }

  /**
   * Find worktree by coordinator ID prefix and repo
   * Used for recovery when coordinator state is lost but worktrees exist
   */
  findWorktreeByCoordinatorPrefix(coordinatorSessionIdOrPrefix: string, repo: RepoName): CodeChangeWorktree | undefined {
    // Extract the short ID from the prefix
    const prefix = extractShortId(coordinatorSessionIdOrPrefix);

    for (const [setCoordinatorId, set] of this.worktreeSets.entries()) {
      // Check if this set's coordinatorSessionId contains the prefix
      if (setCoordinatorId.includes(prefix)) {
        const worktree = set.worktrees.get(repo);
        if (worktree) {
          console.log(`[MultiRepoWorktreeManager] Found worktree by prefix ${prefix}: ${worktree.path}`);
          return worktree;
        }
      }
    }
    return undefined;
  }

  /**
   * Update worktree status
   */
  updateWorktreeStatus(params: {
    coordinatorSessionId: string;
    repo: RepoName;
    status: CodeChangeWorktree['status'];
    prUrl?: string;
  }): void {
    const { coordinatorSessionId, repo, status, prUrl } = params;
    const worktree = this.getWorktree(coordinatorSessionId, repo);
    if (worktree) {
      worktree.status = status;
      worktree.lastUsedAt = new Date();
      if (prUrl) {
        worktree.prUrl = prUrl;
      }
    }
  }

  /**
   * Mark a worktree set as completed (all repos done)
   */
  markSetCompleted(coordinatorSessionId: string): void {
    const set = this.worktreeSets.get(coordinatorSessionId);
    if (!set) return;

    for (const worktree of set.worktrees.values()) {
      if (worktree.status === 'running') {
        worktree.status = 'completed';
      }
    }

    console.log(`[MultiRepoWorktreeManager] Marked set ${coordinatorSessionId} as completed`);
  }

  /**
   * Remove a worktree set completely
   */
  async removeWorktreeSet(coordinatorSessionId: string): Promise<void> {
    const set = this.worktreeSets.get(coordinatorSessionId);
    if (!set) return;

    console.log(`[MultiRepoWorktreeManager] Removing worktree set for ${coordinatorSessionId}`);

    for (const [repoName, worktree] of set.worktrees) {
      await this.removeWorktree(worktree);
    }

    this.worktreeSets.delete(coordinatorSessionId);
  }

  /**
   * Remove a single worktree
   */
  private async removeWorktree(worktree: CodeChangeWorktree): Promise<void> {
    const repoConfig = this.repoConfigs.get(worktree.repo);
    if (!repoConfig) return;

    worktree.status = 'cleaning';

    try {
      // Remove git worktree
      execSync(`git worktree remove "${worktree.path}" --force`, {
        cwd: repoConfig.mainPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      // Delete the branch
      execSync(`git branch -D "${worktree.branch}"`, {
        cwd: repoConfig.mainPath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });

      console.log(`[MultiRepoWorktreeManager] Removed worktree: ${worktree.id}`);
    } catch (error) {
      console.error(`[MultiRepoWorktreeManager] Failed to remove worktree ${worktree.id}:`, error);
    }
  }

  /**
   * Start cleanup interval for idle worktree sets
   */
  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(async () => {
      const now = Date.now();

      for (const [sessionId, set] of this.worktreeSets) {
        // Check if all worktrees are completed and idle
        let allCompleted = true;
        let oldestLastUsed = now;

        for (const worktree of set.worktrees.values()) {
          if (worktree.status !== 'completed' && worktree.status !== 'failed') {
            allCompleted = false;
          }
          if (worktree.lastUsedAt.getTime() < oldestLastUsed) {
            oldestLastUsed = worktree.lastUsedAt.getTime();
          }
        }

        const idleTime = now - oldestLastUsed;
        if (allCompleted && idleTime > this.config.idleTimeoutMs) {
          console.log(`[MultiRepoWorktreeManager] Cleaning up idle worktree set: ${sessionId}`);
          await this.removeWorktreeSet(sessionId);
        }
      }
    }, 60000); // Check every minute
  }

  /**
   * Get available repos
   */
  getAvailableRepos(): RepoName[] {
    return this.config.repos
      .filter((repo) => fs.existsSync(repo.mainPath))
      .map((repo) => repo.name);
  }

  /**
   * Get repo config
   */
  getRepoConfig(repo: RepoName): RepoConfig | undefined {
    return this.repoConfigs.get(repo);
  }

  /**
   * Get status summary
   */
  getStatus(): {
    activeSets: number;
    totalWorktrees: number;
    byRepo: Record<RepoName, number>;
  } {
    const byRepo: Record<string, number> = {};

    for (const repo of this.config.repos) {
      byRepo[repo.name] = 0;
    }

    let totalWorktrees = 0;
    for (const set of this.worktreeSets.values()) {
      for (const [repoName, worktree] of set.worktrees) {
        if (worktree.status === 'running') {
          byRepo[repoName]++;
          totalWorktrees++;
        }
      }
    }

    return {
      activeSets: this.worktreeSets.size,
      totalWorktrees,
      byRepo: byRepo as Record<RepoName, number>,
    };
  }

  /**
   * Shutdown cleanup
   */
  async shutdown(): Promise<void> {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }
    console.log('[MultiRepoWorktreeManager] Shutdown complete');
  }
}

// Singleton instance
let multiRepoManager: MultiRepoWorktreeManager | null = null;

export function getMultiRepoWorktreeManager(config?: Partial<MultiRepoWorktreeConfig>): MultiRepoWorktreeManager {
  if (!multiRepoManager) {
    multiRepoManager = new MultiRepoWorktreeManager(config);
  }
  return multiRepoManager;
}
