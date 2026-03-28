/**
 * CLI Runner Types
 *
 * Core interfaces for the extensible CLI runner architecture.
 * Supports multiple AI CLI tools (Claude, Codex, Cursor) with a common interface.
 */

import { AppContext, InvestigationContext } from '../../nats/types';

export type CLIProvider = 'claude' | 'codex' | 'cursor' | string;

/**
 * Capabilities that vary between CLI providers
 */
export interface RunnerCapabilities {
  /** Can we control session ID upfront? (Claude: yes via --session-id, others: no) */
  supportsSessionId: boolean;
  /** Can resume previous sessions? */
  supportsResume: boolean;
  /** Needs file written before session? (Cursor: .cursorrules) */
  requiresFileSetup: boolean;
}

/**
 * Configuration for starting a CLI session
 */
export interface RunnerConfig {
  sessionId: string;
  worktreePath: string;
  prompt: string;
  app: AppContext;
  context?: InvestigationContext;
  mode: 'investigation' | 'coding';
  model?: string;
  maxBudgetUsd?: number;
  additionalDirs?: string[];
  skipPermissions?: boolean;
  sessionContext?: SessionContext;
  /** RBAC: user's resolved roles for skill/env filtering */
  userRoles?: string[];
}

/**
 * Parameters for resuming/following up on an existing CLI session
 */
export interface ResumeSessionParams {
  sessionId: string;
  prompt: string;
  worktreePathOverride?: string;
  additionalDirs?: string[];
  allowEdit?: boolean;
  /** RBAC: followup user's resolved roles for env/skill re-evaluation */
  userRoles?: string[];
}

/**
 * Context for organizing logs by session (for child agents in coding mode)
 */
export interface SessionContext {
  /** Session ID (inv-{uuid}) - new format */
  sessionId?: string;
  /** @deprecated Use sessionId - for backwards compatibility */
  coordinatorId?: string;
  /** @deprecated Link to parent investigation */
  investigationId?: string;
  /** Which repo this agent is working on */
  repo: AppContext;
  /** Agent ID (agent-{uuid}) */
  agentId: string;
}

/** Deprecated: Use SessionContext instead */
export type CoordinatorContext = SessionContext;

/**
 * Chunk of streaming output from CLI
 */
export interface RunnerChunk {
  type: 'text' | 'tool_use' | 'tool_result' | 'complete' | 'error' | 'status';
  content: string;
  timestamp: Date;
  metadata?: {
    sessionId?: string;
    prUrl?: string;
  };
}

/** Callback for handling streaming chunks */
export type ChunkHandler = (chunk: RunnerChunk) => void;

/**
 * Common runner configuration (shared across providers)
 */
export interface BaseRunnerConfig {
  model: string;
  maxBudgetUsd?: number;
  mcpConfigPath?: string;
  timeoutMs: number;
  logsDir: string;
  skipPermissions?: boolean;
}

/**
 * CLI-specific configuration (extends base)
 */
export interface CLIRunnerConfig extends BaseRunnerConfig {
  cliPath: string;
}

/**
 * Active session state
 */
export interface RunnerSession {
  id: string;
  process: import('child_process').ChildProcess | null;
  worktreePath: string;
  startedAt: Date;
  isRunning: boolean;
  timeoutId?: NodeJS.Timeout;
  logFile?: string;
  sessionContext?: SessionContext;
}

/**
 * Interface for CLI runners
 */
export interface ICLIRunner {
  readonly provider: CLIProvider;
  readonly capabilities: RunnerCapabilities;

  /**
   * Optional setup before session (e.g., write .cursorrules for Cursor)
   */
  prepareSession?(config: RunnerConfig): Promise<void>;

  /**
   * Start a new CLI session
   */
  startSession(config: RunnerConfig, onChunk?: ChunkHandler): Promise<void>;

  /**
   * Resume an existing session with a follow-up prompt
   */
  resumeSession(params: ResumeSessionParams, onChunk?: ChunkHandler): Promise<void>;

  /**
   * Stop a running session
   */
  stopSession(sessionId: string): void;

  /**
   * Check if a session is running
   */
  isRunning(sessionId: string): boolean;

  /**
   * Get session info for persistence
   */
  getSessionInfo(sessionId: string): { sessionId: string; worktreePath: string } | undefined;

  /**
   * Get number of active sessions
   */
  getActiveCount(): number;

  /**
   * Shutdown all sessions
   */
  shutdown(): Promise<void>;

  /**
   * Stop a session (alias for stopSession)
   */
  stop(sessionId: string): void;

  /**
   * Register event handler (from EventEmitter)
   */
  on(event: string | symbol, listener: (...args: any[]) => void): this;

  // =========================================================================
  // Simple prompt API for one-shot usage (e.g., summarization)
  // =========================================================================

  /**
   * Send a simple prompt and get a response (non-streaming)
   * Used for tasks like summarization that don't need session management.
   *
   * @param prompt The prompt to send
   * @param options Optional configuration
   * @returns The full text response
   */
  prompt(prompt: string, options?: SimplePromptOptions): Promise<string>;
}

/**
 * Options for simple one-shot prompts
 */
export interface SimplePromptOptions {
  /** Working directory for the CLI process */
  cwd?: string;
  /** Model to use (overrides default) */
  model?: string;
  /** Timeout in milliseconds */
  timeoutMs?: number;
  /** Max turns for the prompt (default: 1) */
  maxTurns?: number;
}
