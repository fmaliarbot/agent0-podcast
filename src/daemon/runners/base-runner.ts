/**
 * Base Runner
 *
 * Shared process management for CLI runners.
 * Handles session tracking, timeout management, and log file handling.
 */

import { spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import {
  CLIProvider,
  RunnerCapabilities,
  BaseRunnerConfig,
  RunnerSession,
  RunnerChunk,
  ChunkHandler,
  RunnerConfig,
  ResumeSessionParams,
  ICLIRunner,
  SimplePromptOptions,
} from './types';
import { buildClaudeEnv } from '../auth';

let soulPromptCache: string | null = null;

/**
 * Load SOUL.md from the project root. Cached after first read.
 * Returns empty string if the file doesn't exist.
 */
export function loadSoulPrompt(): string {
  if (soulPromptCache !== null) return soulPromptCache;
  try {
    const soulPath = path.resolve(process.env.AGENT0_APP_PATH || process.cwd(), 'SOUL.md');
    soulPromptCache = fs.readFileSync(soulPath, 'utf-8').trim();
    console.log(`[BaseRunner] Loaded SOUL.md (${soulPromptCache.length} chars)`);
  } catch {
    soulPromptCache = '';
  }
  return soulPromptCache;
}

/**
 * Default environment builder (uses Claude auth)
 */
function defaultBuildEnv(additionalEnv: Record<string, string> = {}): Record<string, string | undefined> {
  return buildClaudeEnv(additionalEnv);
}

/**
 * Command to execute for a CLI session
 */
export interface CLICommand {
  command: string;
  args: string[];
}

/**
 * Abstract base class for CLI runners
 */
export abstract class BaseRunner extends EventEmitter implements ICLIRunner {
  abstract readonly provider: CLIProvider;
  abstract readonly capabilities: RunnerCapabilities;

  protected config: BaseRunnerConfig;
  protected sessions: Map<string, RunnerSession> = new Map();

  constructor(config: BaseRunnerConfig) {
    super();
    this.config = config;

    // Ensure logs directory exists
    fs.mkdirSync(this.config.logsDir, { recursive: true });
  }

  /**
   * Build the CLI command for starting a session (implemented by subclasses)
   */
  protected abstract buildStartCommand(config: RunnerConfig, systemPrompt: string): CLICommand;

  /**
   * Build the CLI command for resuming a session (implemented by subclasses)
   */
  protected abstract buildResumeCommand(params: ResumeSessionParams & { worktreePath: string }): CLICommand;

  /**
   * Parse CLI output (implemented by subclasses)
   */
  protected abstract parseOutput(json: any): RunnerChunk | null;

  /**
   * Build the system prompt (implemented by subclasses)
   */
  protected abstract buildSystemPrompt(config: RunnerConfig): string;

  /**
   * Optional setup before session (e.g., write .cursorrules for Cursor)
   */
  async prepareSession?(config: RunnerConfig): Promise<void>;

  /**
   * Build environment setup commands
   */
  protected buildEnvSetup(): string {
    return `cd "$WORKTREE_PATH"`;
  }

  /**
   * Build environment variables for the CLI process.
   * Subclasses can override this to provide provider-specific environment.
   */
  protected buildProcessEnv(additionalEnv: Record<string, string> = {}): Record<string, string | undefined> {
    return defaultBuildEnv(additionalEnv);
  }

  /**
   * Filter a list of directories to only those that exist
   */
  protected getExistingDirs(dirs: string[]): string[] {
    const result = dirs.filter(dir => {
      try {
        const exists = fs.existsSync(dir);
        console.log(`[${this.provider}Runner] Checking dir ${dir}: exists=${exists}`);
        return exists;
      } catch (e) {
        console.log(`[${this.provider}Runner] Error checking dir ${dir}: ${e}`);
        return false;
      }
    });
    console.log(`[${this.provider}Runner] Filtered dirs: ${result.join(', ')}`);
    return result;
  }

  /**
   * Start a new CLI session
   */
  async startSession(config: RunnerConfig, onChunk?: ChunkHandler): Promise<void> {
    const { sessionId, worktreePath, prompt, sessionContext } = config;

    console.log(`[${this.provider}Runner] Starting ${config.mode === 'coding' ? 'coding agent' : 'investigation'} ${sessionId}`);

    // Optional preparation (e.g., write .cursorrules)
    if (this.prepareSession) {
      await this.prepareSession(config);
    }

    const systemPrompt = this.buildSystemPrompt(config);
    const { command, args } = this.buildStartCommand(config, systemPrompt);

    // Get session ID from context for logging
    const effectiveContextSessionId = sessionContext?.sessionId || sessionContext?.coordinatorId;

    // Build bash script - prompt passed via stdin to avoid shell escaping issues
    const cliCmd = `${command} ${args.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ')}`;
    console.log(`[${this.provider}Runner] Command: ${cliCmd}`);
    const bashScript = `
${this.buildEnvSetup()}
export WORKTREE_PATH="${worktreePath}"
${cliCmd}
`;

    // Spawn process - use provider-specific environment
    const sessionDir = `/repos/sessions/investigation-${config.sessionId.substring(0, 8)}`;
    const env = this.buildProcessEnv({ WORKTREE_PATH: worktreePath, SESSION_DIR: sessionDir, SESSION_ID: config.sessionId });
    const proc = spawn('bash', ['-c', bashScript], {
      cwd: worktreePath,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Write prompt to stdin - bypasses shell parsing entirely
    proc.stdin?.write(prompt);
    proc.stdin?.end();

    // Create log file
    const logFile = this.createLogFile(sessionId, sessionContext, effectiveContextSessionId);

    const session: RunnerSession = {
      id: sessionId,
      process: proc,
      worktreePath,
      startedAt: new Date(),
      isRunning: true,
      logFile,
      sessionContext,
    };

    this.sessions.set(sessionId, session);

    // Set up output handling
    this.setupOutputHandling(proc, session, onChunk, logFile);

    // Set timeout
    session.timeoutId = setTimeout(() => {
      if (session.isRunning) {
        console.log(`[${this.provider}Runner] Session ${sessionId} timed out`);
        this.stopSession(sessionId);
      }
    }, this.config.timeoutMs);
  }

  /**
   * Resume an existing session (send follow-up)
   */
  async resumeSession(
    params: ResumeSessionParams,
    onChunk?: ChunkHandler,
  ): Promise<void> {
    const { sessionId, prompt, worktreePathOverride, additionalDirs, allowEdit } = params;
    let session = this.sessions.get(sessionId);

    // If session doesn't exist in memory, create minimal entry for resumption
    if (!session) {
      console.log(`[${this.provider}Runner] Session ${sessionId} not in memory, creating for resume`);
      const worktreePath = worktreePathOverride || process.env.REPOS_PATH || '/repos';
      session = {
        id: sessionId,
        process: null,
        worktreePath,
        startedAt: new Date(),
        isRunning: false,
      };
      this.sessions.set(sessionId, session);
    }

    if (session.isRunning) {
      // If still running, queue the follow-up
      console.log(`[${this.provider}Runner] Session ${sessionId} still running, queuing follow-up`);
      this.once('complete', () => {
        this.resumeSession(params, onChunk);
      });
      return;
    }

    console.log(`[${this.provider}Runner] Resuming session ${sessionId}`);
    const { command, args } = this.buildResumeCommand({
      sessionId,
      prompt,
      worktreePath: session.worktreePath,
      additionalDirs,
      allowEdit,
    });

    // Build bash script - prompt passed via stdin to avoid shell escaping issues
    const cliCmd = `${command} ${args.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ')}`;
    const bashScript = `
${this.buildEnvSetup()}
export WORKTREE_PATH="${session.worktreePath}"
${cliCmd}
`;

    // Spawn process - use provider-specific environment
    const sessionDir = `/repos/sessions/investigation-${session.id.substring(0, 8)}`;
    const plansDir = additionalDirs?.find(d => d.includes('/repos/sessions/plans-'));
    const envVars: Record<string, string> = { WORKTREE_PATH: session.worktreePath, SESSION_DIR: sessionDir };
    if (plansDir) envVars.PLANS_DIR = plansDir;
    const env = this.buildProcessEnv(envVars);
    const proc = spawn('bash', ['-c', bashScript], {
      cwd: session.worktreePath,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Write prompt to stdin - bypasses shell parsing entirely
    proc.stdin?.write(prompt);
    proc.stdin?.end();

    session.process = proc;
    session.isRunning = true;
    session.startedAt = new Date();

    // Ensure we have a log file
    if (!session.logFile) {
      session.logFile = path.join(this.config.logsDir, `${session.id}.jsonl`);
    }
    fs.appendFileSync(session.logFile, `\n--- RESUMED: ${new Date().toISOString()} ---\n`);

    // Set up output handling
    this.setupOutputHandling(proc, session, onChunk, session.logFile);

    // Set timeout
    session.timeoutId = setTimeout(() => {
      if (session.isRunning) {
        console.log(`[${this.provider}Runner] Resume session ${session.id} timed out`);
        this.stopSession(session.id);
      }
    }, this.config.timeoutMs);
  }

  /**
   * Stop a running session
   */
  stopSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session?.process && session.isRunning) {
      session.process.kill('SIGTERM');
      session.isRunning = false;
      console.log(`[${this.provider}Runner] Stopped session ${sessionId}`);
    }
  }

  /**
   * Check if a session is running
   */
  isRunning(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.isRunning || false;
  }

  /**
   * Get session info for persistence
   */
  getSessionInfo(sessionId: string): { sessionId: string; worktreePath: string } | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    return {
      sessionId: session.id,
      worktreePath: session.worktreePath,
    };
  }

  /**
   * Get active session count
   */
  getActiveCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.isRunning) count++;
    }
    return count;
  }

  /**
   * Shutdown all sessions
   */
  async shutdown(): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.isRunning) {
        this.stopSession(id);
      }
    }
    this.sessions.clear();
    console.log(`[${this.provider}Runner] Shutdown complete`);
  }

  /**
   * Stop a session (alias for stopSession)
   */
  stop(sessionId: string): void {
    this.stopSession(sessionId);
  }

  /**
   * Create log file for session
   */
  private createLogFile(
    sessionId: string,
    sessionContext?: RunnerConfig['sessionContext'],
    effectiveContextSessionId?: string
  ): string {
    let logFile: string;
    if (sessionContext && effectiveContextSessionId) {
      const logsDir = path.join(this.config.logsDir, effectiveContextSessionId);
      fs.mkdirSync(logsDir, { recursive: true });
      logFile = path.join(logsDir, `${sessionContext.repo}-${sessionContext.agentId}.jsonl`);

      // Write metadata header
      const metadata = {
        type: 'metadata',
        sessionId: sessionId,
        coordinatorId: sessionContext.coordinatorId,
        repo: sessionContext.repo,
        agentId: sessionContext.agentId,
        startedAt: new Date().toISOString(),
      };
      fs.writeFileSync(logFile, JSON.stringify(metadata) + '\n');
    } else {
      logFile = path.join(this.config.logsDir, `${sessionId}.jsonl`);
      fs.writeFileSync(logFile, '');
    }
    console.log(`[${this.provider}Runner] Logging session to: ${logFile}`);
    return logFile;
  }

  /**
   * Set up stdout/stderr handling for process
   */
  private setupOutputHandling(
    proc: ChildProcess,
    session: RunnerSession,
    onChunk: ChunkHandler | undefined,
    logFile: string
  ): void {
    let buffer = '';
    let stderrBuffer = '';
    let receivedOutput = false;
    let foundSuccessIndicator = false;
    let sentComplete = false;

    proc.stdout?.on('data', (data: Buffer) => {
      fs.appendFileSync(logFile, data);

      const dataStr = data.toString();
      buffer += dataStr;
      receivedOutput = true;

      // Detect success indicators
      if (!foundSuccessIndicator) {
        if ((dataStr.includes('github.com') && dataStr.includes('/pull/')) ||
            (dataStr.includes('bitbucket.org') && dataStr.includes('/pull-requests/')) ||
            dataStr.includes('Creating pull request') ||
            dataStr.includes('pull request created')) {
          foundSuccessIndicator = true;
          console.log(`[${this.provider}Runner] Detected PR creation for ${session.id}`);
        }
      }

      // Process complete lines
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;

        try {
          const json = JSON.parse(line);
          const chunk = this.parseOutput(json);
          if (chunk) {
            if (chunk.type === 'complete' && sentComplete) {
              console.log(`[${this.provider}Runner] Skipping duplicate completion for ${session.id}`);
              continue;
            }

            onChunk?.(chunk);
            this.emit('chunk', session.id, chunk);

            if (chunk.type === 'complete') {
              sentComplete = true;
            }
          }
        } catch {
          onChunk?.({
            type: 'text',
            content: line,
            timestamp: new Date(),
          });
        }
      }
    });

    proc.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      stderrBuffer += text;
      console.error(`[${this.provider}Runner] stderr: ${text}`);
    });

    proc.on('close', (code) => {
      session.isRunning = false;

      if (session.timeoutId) {
        clearTimeout(session.timeoutId);
        session.timeoutId = undefined;
      }

      // Process remaining buffer
      if (buffer.trim()) {
        onChunk?.({
          type: 'text',
          content: buffer,
          timestamp: new Date(),
        });
      }

      // Handle different exit scenarios
      const isTimeout = code === 143;
      const isError = code !== 0 && code !== null;
      const noOutput = !receivedOutput;

      if (isTimeout) {
        const timeoutMins = Math.round(this.config.timeoutMs / 60000);
        console.log(`[${this.provider}Runner] Session ${session.id} timed out after ${timeoutMins} minutes (code: ${code})`);
        onChunk?.({
          type: 'error',
          content: `Session timed out after ${timeoutMins} minutes`,
          timestamp: new Date(),
        });
        this.emit('error', session.id, new Error(`Session timed out after ${timeoutMins} minutes`));
      } else if (sentComplete) {
        console.log(`[${this.provider}Runner] Session ${session.id} process closed (completion already sent)`);
      } else if (isError && foundSuccessIndicator) {
        console.warn(`[${this.provider}Runner] Session ${session.id} completed with warnings (exit code ${code})`);
        onChunk?.({
          type: 'complete',
          content: '',
          timestamp: new Date(),
        });
      } else if (isError || noOutput) {
        const errorMsg = stderrBuffer.trim() || `Process exited with code ${code}`;
        console.error(`[${this.provider}Runner] Session ${session.id} FAILED (code: ${code}): ${errorMsg}`);
        onChunk?.({
          type: 'error',
          content: `CLI failed (exit code ${code}): ${errorMsg}`,
          timestamp: new Date(),
        });
        this.emit('error', session.id, new Error(errorMsg));
      } else {
        onChunk?.({
          type: 'complete',
          content: '',
          timestamp: new Date(),
        });
        console.log(`[${this.provider}Runner] Session ${session.id} completed successfully`);
      }

      this.emit('complete', session.id, code);
    });

    proc.on('error', (error) => {
      session.isRunning = false;
      if (session.timeoutId) {
        clearTimeout(session.timeoutId);
        session.timeoutId = undefined;
      }
      onChunk?.({
        type: 'error',
        content: error.message,
        timestamp: new Date(),
      });
      this.emit('error', session.id, error);
      console.error(`[${this.provider}Runner] Session ${session.id} error:`, error);
    });
  }

  // =========================================================================
  // Simple Prompt API (for one-shot usage like summarization)
  // =========================================================================

  /**
   * Build CLI command for simple one-shot prompt (implemented by subclasses)
   */
  protected abstract buildSimplePromptCommand(options: SimplePromptOptions): CLICommand;

  /**
   * Send a simple prompt and get a response (non-streaming)
   * Used for tasks like summarization that don't need session management.
   */
  async prompt(promptText: string, options: SimplePromptOptions = {}): Promise<string> {
    const { cwd = process.cwd(), timeoutMs = 120000 } = options;

    return new Promise((resolve, reject) => {
      const { command, args } = this.buildSimplePromptCommand(options);

      // Build bash script
      const cliCmd = `${command} ${args.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ')}`;
      const bashScript = `cd "${cwd}" && ${cliCmd}`;

      // Use provider-specific environment
      const env = this.buildProcessEnv();
      const proc = spawn('bash', ['-c', bashScript], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      // Write prompt to stdin
      proc.stdin?.write(promptText);
      proc.stdin?.end();

      let stdout = '';
      let stderr = '';

      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      // Timeout handling
      const timeout = setTimeout(() => {
        proc.kill('SIGTERM');
        reject(new Error(`CLI timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      proc.on('close', (code) => {
        clearTimeout(timeout);
        if (code === 0) {
          resolve(stdout.trim());
        } else {
          reject(new Error(`CLI exited with code ${code}: ${stderr}`));
        }
      });

      proc.on('error', (err) => {
        clearTimeout(timeout);
        reject(new Error(`CLI spawn error: ${err.message}`));
      });
    });
  }
}
