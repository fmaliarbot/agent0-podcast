/**
 * Shared Claude CLI subprocess utility.
 *
 * Consolidates the spawn-collect-timeout pattern used by:
 * - HaikuBackend (guard queries)
 * - BaseRunner.prompt() (summarization)
 * - PollWatcher (Sonnet interpretation)
 *
 * Uses buildClaudeEnv() for proper auth credential filtering.
 */

import { spawn } from 'child_process';
import { buildClaudeEnv } from './auth';

export interface ClaudeCLIOptions {
  prompt: string;
  model?: string;
  claudePath?: string;
  timeoutMs?: number;
  maxTurns?: number;
  cwd?: string;
  disallowedTools?: string;
  additionalEnv?: Record<string, string>;
  maxRetries?: number;
}

const DEFAULT_MAX_RETRIES = 5;
const BASE_BACKOFF_MS = 1000;

function spawnClaudeCLI(options: ClaudeCLIOptions): Promise<string> {
  const {
    prompt,
    model = 'sonnet',
    claudePath = process.env.CLAUDE_PATH || '/usr/local/bin/claude',
    timeoutMs = 60000,
    maxTurns = 1,
    cwd,
    disallowedTools,
    additionalEnv = {},
  } = options;

  return new Promise((resolve, reject) => {
    const args = ['-p', prompt, '--model', model, '--max-turns', maxTurns.toString()];
    if (disallowedTools) {
      args.push('--disallowedTools', disallowedTools);
    }

    const hasAuthEnvVars = !!process.env.ANTHROPIC_API_KEY || !!process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const env = hasAuthEnvVars
      ? buildClaudeEnv(additionalEnv)
      : { ...process.env, ...additionalEnv, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
    const child = spawn(claudePath, args, {
      env,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Claude CLI (${model}) timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`Claude CLI (${model}) exited with code ${code}: ${stderr.substring(0, 500)}`));
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export async function runClaudeCLI(options: ClaudeCLIOptions): Promise<string> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const model = options.model || 'sonnet';

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await spawnClaudeCLI(options);
    } catch (err) {
      const isLastAttempt = attempt === maxRetries;
      if (isLastAttempt) throw err;

      const backoffMs = BASE_BACKOFF_MS * Math.pow(2, attempt - 1);
      console.warn(
        `[ClaudeCLI] ${model} attempt ${attempt}/${maxRetries} failed: ${(err as Error).message}. ` +
        `Retrying in ${backoffMs}ms...`
      );
      await new Promise(r => setTimeout(r, backoffMs));
    }
  }

  throw new Error('Unreachable');
}
