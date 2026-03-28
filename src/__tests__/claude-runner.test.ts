import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// Mock child_process.spawn
const mockProcess = {
  stdout: new EventEmitter(),
  stderr: new EventEmitter(),
  stdin: { write: vi.fn(), end: vi.fn() },
  kill: vi.fn(),
  on: vi.fn(),
  pid: 12345,
};

vi.mock('child_process', () => ({
  spawn: vi.fn(() => mockProcess),
}));

import { ClaudeRunner, StreamChunk } from '../daemon/claude-runner';
import { spawn } from 'child_process';

describe('ClaudeRunner', () => {
  let runner: ClaudeRunner;
  let testLogsDir: string;
  let originalApiKey: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();

    // Set dummy API key for auth module (tests mock spawn, so CLI is never actually called)
    originalApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-api-key-for-unit-tests';

    // Create temp logs directory
    testLogsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runner-test-'));

    // Reset mock process event emitters
    mockProcess.stdout = new EventEmitter();
    mockProcess.stderr = new EventEmitter();
    mockProcess.stdin = { write: vi.fn(), end: vi.fn() };
    mockProcess.kill = vi.fn();
    mockProcess.on = vi.fn((event, handler) => {
      if (event === 'close') {
        // Store the close handler for later invocation
        (mockProcess as any)._closeHandler = handler;
      }
      if (event === 'error') {
        (mockProcess as any)._errorHandler = handler;
      }
    });

    runner = new ClaudeRunner({
      logsDir: testLogsDir,
      claudePath: '/usr/bin/claude',
      timeoutMs: 5000,
      model: 'sonnet',
    });
  });

  afterEach(() => {
    // Restore original API key
    if (originalApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = originalApiKey;
    }

    // Clean up temp directory
    fs.rmSync(testLogsDir, { recursive: true, force: true });
  });

  describe('configuration', () => {
    it('uses default config values when not provided', () => {
      const defaultRunner = new ClaudeRunner({
        logsDir: testLogsDir,
      });

      expect(defaultRunner).toBeDefined();
    });

    it('uses provided config values', () => {
      const customRunner = new ClaudeRunner({
        model: 'opus',
        maxBudgetUsd: 25,
        timeoutMs: 120000,
        logsDir: testLogsDir,
        claudePath: '/custom/path/claude',
      });

      expect(customRunner).toBeDefined();
    });
  });

  describe('startSession', () => {
    it('spawns Claude CLI process with correct arguments', async () => {
      const sessionId = 'test-session-123';
      const worktreePath = '/repos/live-api';
      const prompt = 'Investigate the issue';

      runner.startSession({
        sessionId,
        worktreePath,
        prompt,
        app: 'live-api',
        mode: 'investigation',
      });

      // Verify spawn was called
      expect(spawn).toHaveBeenCalledWith(
        'bash',
        expect.arrayContaining(['-c', expect.any(String)]),
        expect.objectContaining({
          cwd: worktreePath,
          env: expect.objectContaining({
            WORKTREE_PATH: worktreePath,
          }),
        })
      );

      // Verify bash script contains expected flags
      const spawnCall = (spawn as any).mock.calls[0];
      const bashScript = spawnCall[1][1];
      expect(bashScript).toContain('--session-id');
      expect(bashScript).toContain('--print');
      expect(bashScript).toContain('--output-format');
      expect(bashScript).toContain('stream-json');
    });

    it('creates log file for the session', async () => {
      const sessionId = 'log-test-session';

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      });

      // Log file should be created
      const logFile = path.join(testLogsDir, `${sessionId}.jsonl`);
      expect(fs.existsSync(logFile)).toBe(true);
    });

    it('organizes logs by session ID for child agents', async () => {
      const sessionId = 'child-agent-session';
      const sessionContext = {
        sessionId: 'parent-session-id',
        repo: 'live-api' as const,
        agentId: 'agent-123',
      };

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
        sessionContext,
      });

      // Log file should be in session-specific directory
      const sessionLogsDir = path.join(testLogsDir, 'parent-session-id');
      expect(fs.existsSync(sessionLogsDir)).toBe(true);

      const logFile = path.join(sessionLogsDir, 'live-api-agent-123.jsonl');
      expect(fs.existsSync(logFile)).toBe(true);

      // Check metadata header
      const content = fs.readFileSync(logFile, 'utf8');
      const metadata = JSON.parse(content.split('\n')[0]);
      expect(metadata.type).toBe('metadata');
      expect(metadata.repo).toBe('live-api');
      expect(metadata.agentId).toBe('agent-123');
    });

    it('sets isRunning to true while process is active', async () => {
      const sessionId = 'running-session';

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      });

      expect(runner.isRunning(sessionId)).toBe(true);
    });
  });

  describe('stream chunk parsing', () => {
    it('parses assistant text messages', async () => {
      const sessionId = 'parse-test';
      const chunks: StreamChunk[] = [];

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      const assistantMessage = JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'I found the issue.' }]
        }
      });

      mockProcess.stdout.emit('data', Buffer.from(assistantMessage + '\n'));

      expect(chunks).toHaveLength(1);
      expect(chunks[0].type).toBe('text');
      expect(chunks[0].content).toBe('I found the issue.');
    });

    it('parses result messages as completion', async () => {
      const sessionId = 'result-test';
      const chunks: StreamChunk[] = [];

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      const resultMessage = JSON.stringify({
        type: 'result',
        result: 'Investigation complete'
      });

      mockProcess.stdout.emit('data', Buffer.from(resultMessage + '\n'));

      expect(chunks).toHaveLength(1);
      expect(chunks[0].type).toBe('complete');
    });

    it('parses system init messages as status', async () => {
      const sessionId = 'init-test';
      const chunks: StreamChunk[] = [];

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      const initMessage = JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'claude-cli-session-123'
      });

      mockProcess.stdout.emit('data', Buffer.from(initMessage + '\n'));

      expect(chunks).toHaveLength(1);
      expect(chunks[0].type).toBe('status');
      expect(chunks[0].content).toBe('claude-cli-session-123');
    });

    it('parses tool_use messages', async () => {
      const sessionId = 'tool-use-test';
      const chunks: StreamChunk[] = [];

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      const toolUseMessage = JSON.stringify({
        type: 'tool_use',
        name: 'Read',
        input: { file_path: '/repos/live-api/lib/app.ex' }
      });

      mockProcess.stdout.emit('data', Buffer.from(toolUseMessage + '\n'));

      expect(chunks).toHaveLength(1);
      expect(chunks[0].type).toBe('tool_use');
    });

    it('handles partial JSON lines with buffering', async () => {
      const sessionId = 'buffer-test';
      const chunks: StreamChunk[] = [];

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      // Send partial message
      const fullMessage = JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Complete message' }] }
      });

      // Split message in half
      const part1 = fullMessage.substring(0, 30);
      const part2 = fullMessage.substring(30) + '\n';

      mockProcess.stdout.emit('data', Buffer.from(part1));
      expect(chunks).toHaveLength(0); // Not complete yet

      mockProcess.stdout.emit('data', Buffer.from(part2));
      expect(chunks).toHaveLength(1); // Now complete
      expect(chunks[0].content).toBe('Complete message');
    });

    it('handles multiple messages in single data event', async () => {
      const sessionId = 'multi-msg-test';
      const chunks: StreamChunk[] = [];

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      const msg1 = JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'First' }] }
      });
      const msg2 = JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Second' }] }
      });

      mockProcess.stdout.emit('data', Buffer.from(msg1 + '\n' + msg2 + '\n'));

      expect(chunks).toHaveLength(2);
      expect(chunks[0].content).toBe('First');
      expect(chunks[1].content).toBe('Second');
    });

    it('handles plain text (non-JSON) output', async () => {
      const sessionId = 'plain-text-test';
      const chunks: StreamChunk[] = [];

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      mockProcess.stdout.emit('data', Buffer.from('Plain text output\n'));

      expect(chunks).toHaveLength(1);
      expect(chunks[0].type).toBe('text');
      expect(chunks[0].content).toBe('Plain text output');
    });
  });

  describe('process lifecycle', () => {
    it('emits complete event on successful close', async () => {
      const sessionId = 'close-test';
      const completePromise = new Promise<number>((resolve) => {
        runner.on('complete', (id, code) => {
          if (id === sessionId) resolve(code);
        });
      });

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      });

      // Emit some output first
      mockProcess.stdout.emit('data', Buffer.from('{"type":"result"}\n'));

      // Simulate process close
      const closeHandler = (mockProcess as any)._closeHandler;
      closeHandler(0);

      const exitCode = await completePromise;
      expect(exitCode).toBe(0);
      expect(runner.isRunning(sessionId)).toBe(false);
    });

    it('emits error event on non-zero exit with no output', async () => {
      const sessionId = 'error-exit-test';
      let errorReceived = false;
      const chunks: StreamChunk[] = [];

      runner.on('error', (id) => {
        if (id === sessionId) errorReceived = true;
      });

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      // Add stderr output
      mockProcess.stderr.emit('data', Buffer.from('CLI error message'));

      // Simulate error exit with no stdout
      const closeHandler = (mockProcess as any)._closeHandler;
      closeHandler(1);

      expect(errorReceived).toBe(true);
      expect(chunks.some(c => c.type === 'error')).toBe(true);
    });

    it('treats non-zero exit with PR creation as success', async () => {
      const sessionId = 'pr-success-test';
      const chunks: StreamChunk[] = [];

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      // Emit output containing PR URL (success indicator)
      mockProcess.stdout.emit('data', Buffer.from('Created PR: https://github.com/org/repo/pull/123\n'));

      // Simulate non-zero exit
      const closeHandler = (mockProcess as any)._closeHandler;
      closeHandler(1);

      // Should have complete, not error
      const hasComplete = chunks.some(c => c.type === 'complete');
      const hasError = chunks.some(c => c.type === 'error');
      expect(hasComplete).toBe(true);
      expect(hasError).toBe(false);
    });

    it('prevents duplicate completion events', async () => {
      const sessionId = 'dup-complete-test';
      const chunks: StreamChunk[] = [];

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      }, (chunk) => chunks.push(chunk));

      // Emit result message (sends complete)
      mockProcess.stdout.emit('data', Buffer.from('{"type":"result"}\n'));

      // Emit message_stop (would normally also send complete)
      mockProcess.stdout.emit('data', Buffer.from('{"type":"message_stop"}\n'));

      // Should only have one complete
      const completeChunks = chunks.filter(c => c.type === 'complete');
      expect(completeChunks).toHaveLength(1);
    });
  });

  describe('stop', () => {
    it('kills the running process', () => {
      const sessionId = 'stop-test';

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      });

      runner.stop(sessionId);

      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
      expect(runner.isRunning(sessionId)).toBe(false);
    });

    it('does nothing for non-existent session', () => {
      runner.stop('non-existent');
      expect(mockProcess.kill).not.toHaveBeenCalled();
    });
  });

  describe('getSessionInfo', () => {
    it('returns session info for existing session', () => {
      const sessionId = 'info-test';
      const worktreePath = '/repos/live-api';

      runner.startSession({
        sessionId,
        worktreePath,
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      });

      const info = runner.getSessionInfo(sessionId);
      expect(info).toEqual({
        sessionId,
        worktreePath,
      });
    });

    it('returns undefined for non-existent session', () => {
      const info = runner.getSessionInfo('non-existent');
      expect(info).toBeUndefined();
    });
  });

  describe('getActiveCount', () => {
    it('returns count of running sessions', () => {
      expect(runner.getActiveCount()).toBe(0);

      runner.startSession({ sessionId: 'session-1', worktreePath: '/repos/live-api', prompt: 'Prompt', app: 'live-api', mode: 'investigation' });
      expect(runner.getActiveCount()).toBe(1);

      runner.startSession({ sessionId: 'session-2', worktreePath: '/repos/live-web', prompt: 'Prompt', app: 'live-web', mode: 'investigation' });
      expect(runner.getActiveCount()).toBe(2);

      runner.stop('session-1');
      expect(runner.getActiveCount()).toBe(1);
    });
  });

  describe('shutdown', () => {
    it('stops all running sessions', async () => {
      runner.startSession({ sessionId: 'session-1', worktreePath: '/repos/live-api', prompt: 'Prompt', app: 'live-api', mode: 'investigation' });
      runner.startSession({ sessionId: 'session-2', worktreePath: '/repos/live-web', prompt: 'Prompt', app: 'live-web', mode: 'investigation' });

      expect(runner.getActiveCount()).toBe(2);

      await runner.shutdown();

      expect(runner.getActiveCount()).toBe(0);
    });
  });

  describe('resumeSession', () => {
    it('creates session entry for resume when not in memory', async () => {
      const sessionId = 'followup-test';
      const worktreePath = '/repos/live-api';

      await runner.resumeSession({
        sessionId,
        prompt: 'Follow-up prompt',
        worktreePathOverride: worktreePath,
      });

      // Process should be spawned with --resume flag
      expect(spawn).toHaveBeenCalled();
      const spawnCall = (spawn as any).mock.calls[0];
      const bashScript = spawnCall[1][1];
      expect(bashScript).toContain('--resume');
      expect(bashScript).toContain(sessionId);
    });
  });

  describe('system prompt building', () => {
    it('includes app context in system prompt', async () => {
      runner.startSession({
        sessionId: 'prompt-test',
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      });

      const spawnCall = (spawn as any).mock.calls[0];
      const bashScript = spawnCall[1][1];

      // Should include app-specific context
      expect(bashScript).toContain('--append-system-prompt');
    });

    it('enables editing tools when mode is coding', async () => {
      runner.startSession({
        sessionId: 'edit-test',
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'coding',
      });

      const spawnCall = (spawn as any).mock.calls[0];
      const bashScript = spawnCall[1][1];

      // Should NOT disallow Edit/Write
      expect(bashScript).toContain('--disallowedTools');
      expect(bashScript).not.toContain('Edit,Write');
    });

    it('disables editing tools for investigations', async () => {
      runner.startSession({
        sessionId: 'no-edit-test',
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      });

      const spawnCall = (spawn as any).mock.calls[0];
      const bashScript = spawnCall[1][1];

      // Edit disallowed, Write allowed (path-scoped to session dir)
      expect(bashScript).toContain('Edit');
      expect(bashScript).not.toMatch(/disallowedTools.*Write/);
    });

    it('includes investigation context in system prompt', async () => {
      runner.startSession({
        sessionId: 'context-test',
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
        context: {
          streamId: '12345',
          orderId: 'ORD-999',
          userId: 'user-123',
        },
      });

      const spawnCall = (spawn as any).mock.calls[0];
      const bashScript = spawnCall[1][1];

      // Context is in the system prompt (appended), not directly in bash script
      // The prompt contains context markers
      expect(bashScript).toContain('--append-system-prompt');
    });

    it('uses prod context when ENVIRONMENT=prod', async () => {
      const origEnv = process.env.ENVIRONMENT;
      process.env.ENVIRONMENT = 'prod';
      try {
        runner.startSession({
          sessionId: 'env-prod-test',
          worktreePath: '/repos/live-api',
          prompt: 'Test prompt',
          app: 'live-api',
          mode: 'investigation',
        });
        const spawnCall = (spawn as any).mock.calls[0];
        const bashScript = spawnCall[1][1] as string;

        expect(bashScript).toContain('a production');
        expect(bashScript).toContain('Production PostgreSQL');
        expect(bashScript).toContain('Production MySQL');
        expect(bashScript).not.toContain('Prod database credentials are NOT available');
      } finally {
        process.env.ENVIRONMENT = origEnv;
      }
    });

    it('uses dev context when ENVIRONMENT=dev', async () => {
      const origEnv = process.env.ENVIRONMENT;
      process.env.ENVIRONMENT = 'dev';
      try {
        runner.startSession({
          sessionId: 'env-dev-test',
          worktreePath: '/repos/live-api',
          prompt: 'Test prompt',
          app: 'live-api',
          mode: 'investigation',
        });
        const spawnCall = (spawn as any).mock.calls[0];
        const bashScript = spawnCall[1][1] as string;

        expect(bashScript).toContain('a dev environment');
        expect(bashScript).toContain('Dev PostgreSQL');
        expect(bashScript).toContain('Dev MySQL');
        expect(bashScript).toContain('Prod database credentials are NOT available');
        expect(bashScript).not.toContain('Production PostgreSQL');
        expect(bashScript).not.toContain('Production MySQL');
      } finally {
        process.env.ENVIRONMENT = origEnv;
      }
    });

    it('defaults to dev when ENVIRONMENT is not set', async () => {
      const origEnv = process.env.ENVIRONMENT;
      delete process.env.ENVIRONMENT;
      try {
        runner.startSession({
          sessionId: 'env-unset-test',
          worktreePath: '/repos/live-api',
          prompt: 'Test prompt',
          app: 'live-api',
          mode: 'investigation',
        });
        const spawnCall = (spawn as any).mock.calls[0];
        const bashScript = spawnCall[1][1] as string;

        expect(bashScript).toContain('a dev environment');
        expect(bashScript).toContain('Dev MySQL');
        expect(bashScript).not.toContain('Production MySQL');
      } finally {
        process.env.ENVIRONMENT = origEnv;
      }
    });
  });

  describe('event emission', () => {
    it('emits chunk events for parsed output', async () => {
      const sessionId = 'event-test';
      const emittedChunks: StreamChunk[] = [];

      runner.on('chunk', (id, chunk) => {
        if (id === sessionId) emittedChunks.push(chunk);
      });

      runner.startSession({
        sessionId,
        worktreePath: '/repos/live-api',
        prompt: 'Test prompt',
        app: 'live-api',
        mode: 'investigation',
      });

      mockProcess.stdout.emit('data', Buffer.from('{"type":"result"}\n'));

      expect(emittedChunks).toHaveLength(1);
    });
  });
});

describe('CLI command construction', () => {
  // These tests verify all CLI flags are correctly constructed
  // CRITICAL FOR PHASE 1: Any refactoring must preserve these exact flag patterns
  let runner: ClaudeRunner;
  let testLogsDir: string;
  let originalApiKey: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    originalApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-api-key';
    testLogsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-test-'));

    mockProcess.stdout = new EventEmitter();
    mockProcess.stderr = new EventEmitter();
    mockProcess.on = vi.fn();
  });

  afterEach(() => {
    if (originalApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = originalApiKey;
    }
    fs.rmSync(testLogsDir, { recursive: true, force: true });
  });

  describe('investigation mode flags', () => {
    it('includes all required flags for investigation mode', () => {
      runner = new ClaudeRunner({
        logsDir: testLogsDir,
        claudePath: '/usr/bin/claude',
        model: 'opus',
        maxBudgetUsd: 15,
      });

      runner.startSession({
        sessionId: 'inv-session-123',
        worktreePath: '/repos/live-api',
        prompt: 'Investigate issue',
        app: 'live-api',
        mode: 'investigation',
      });

      const bashScript = (spawn as any).mock.calls[0][1][1];

      // Required flags for all modes
      expect(bashScript).toContain("'--print'");
      expect(bashScript).toContain("'--verbose'");
      expect(bashScript).toContain("'--output-format'");
      expect(bashScript).toContain("'stream-json'");
      expect(bashScript).toContain("'--model'");
      expect(bashScript).toContain("'opus'");
      expect(bashScript).toContain("'--session-id'");
      expect(bashScript).toContain("'inv-session-123'");
      expect(bashScript).toContain("'--append-system-prompt'");
      expect(bashScript).toContain("'--max-budget-usd'");
      expect(bashScript).toContain("'15'");

      // Investigation-specific: Edit in disallowedTools, Write path-scoped to session dir
      expect(bashScript).toContain("'--disallowedTools'");
      expect(bashScript).toContain('Edit');
      expect(bashScript).not.toMatch(/disallowedTools.*Write/);

      // Investigation-specific: allowedTools (DB-specific tools like ssh/psql come from skills manifest)
      expect(bashScript).toContain("'--allowedTools'");
      expect(bashScript).toContain('Bash(curl:*)');
      expect(bashScript).toContain('Bash(grep:*)');
    });

    it('does NOT include --dangerously-skip-permissions by default', () => {
      runner = new ClaudeRunner({
        logsDir: testLogsDir,
        claudePath: '/usr/bin/claude',
      });

      runner.startSession({ sessionId: 'test', worktreePath: '/repos', prompt: 'prompt', app: 'live-api', mode: 'investigation' });

      const bashScript = (spawn as any).mock.calls[0][1][1];
      expect(bashScript).not.toContain('--dangerously-skip-permissions');
    });

    it('includes --dangerously-skip-permissions when configured', () => {
      runner = new ClaudeRunner({
        logsDir: testLogsDir,
        claudePath: '/usr/bin/claude',
        dangerouslySkipPermissions: true,
      });

      runner.startSession({ sessionId: 'test', worktreePath: '/repos', prompt: 'prompt', app: 'live-api', mode: 'investigation' });

      const bashScript = (spawn as any).mock.calls[0][1][1];
      expect(bashScript).toContain("'--dangerously-skip-permissions'");
    });

    it('includes --mcp-config when configured', () => {
      runner = new ClaudeRunner({
        logsDir: testLogsDir,
        claudePath: '/usr/bin/claude',
        mcpConfigPath: '/path/to/mcp.json',
      });

      runner.startSession({ sessionId: 'test', worktreePath: '/repos', prompt: 'prompt', app: 'live-api', mode: 'investigation' });

      const bashScript = (spawn as any).mock.calls[0][1][1];
      expect(bashScript).toContain("'--mcp-config'");
      expect(bashScript).toContain("'/path/to/mcp.json'");
    });
  });

  describe('coding mode flags', () => {
    it('does NOT include Edit,Write in disallowedTools when mode is coding', () => {
      runner = new ClaudeRunner({
        logsDir: testLogsDir,
        claudePath: '/usr/bin/claude',
      });

      runner.startSession({
        sessionId: 'coding-session',
        worktreePath: '/repos/live-api',
        prompt: 'Implement feature',
        app: 'live-api',
        mode: 'coding',
      });

      const bashScript = (spawn as any).mock.calls[0][1][1];

      // Should have disallowedTools but WITHOUT Edit,Write
      expect(bashScript).toContain("'--disallowedTools'");
      expect(bashScript).toContain('EnterPlanMode,ExitPlanMode,AskUserQuestion');
      // The disallowedTools value should NOT contain Edit,Write
      expect(bashScript).not.toMatch(/--disallowedTools'[^']*Edit,Write/);
    });

    it('includes DB query allowedTools in coding mode', () => {
      runner = new ClaudeRunner({
        logsDir: testLogsDir,
        claudePath: '/usr/bin/claude',
      });

      runner.startSession({
        sessionId: 'coding-session',
        worktreePath: '/repos/live-api',
        prompt: 'Implement feature',
        app: 'live-api',
        mode: 'coding',
      });

      const bashScript = (spawn as any).mock.calls[0][1][1];

      // Coding mode includes base dev tools (DB-specific tools like psql come from skills manifest)
      expect(bashScript).toContain('Bash(git:*)');
      expect(bashScript).toContain('Bash(npm:*)');
    });
  });

  describe('resume mode flags', () => {
    it('includes --resume flag with session ID', async () => {
      runner = new ClaudeRunner({
        logsDir: testLogsDir,
        claudePath: '/usr/bin/claude',
      });

      await runner.resumeSession({
        sessionId: 'resume-session-456',
        prompt: 'Follow-up question',
        worktreePathOverride: '/repos/live-api',
      });

      const bashScript = (spawn as any).mock.calls[0][1][1];

      expect(bashScript).toContain("'--resume'");
      expect(bashScript).toContain("'resume-session-456'");
      expect(bashScript).toContain("'--print'");
      expect(bashScript).toContain("'--verbose'");
      expect(bashScript).toContain("'--output-format'");
      expect(bashScript).toContain("'stream-json'");
      expect(bashScript).toContain("'--disallowedTools'");
    });

    it('includes --add-dir when additional directories provided', async () => {
      runner = new ClaudeRunner({
        logsDir: testLogsDir,
        claudePath: '/usr/bin/claude',
      });

      await runner.resumeSession({
        sessionId: 'resume-session',
        prompt: 'Follow-up',
        worktreePathOverride: '/repos/live-api',
        additionalDirs: ['/repos/sessions/plans-abc123'],
      });

      const bashScript = (spawn as any).mock.calls[0][1][1];

      expect(bashScript).toContain("'--add-dir'");
      expect(bashScript).toContain('/repos/sessions/plans-abc123');
    });

    it('scopes Write to plans worktree in planning mode, blocks Edit', async () => {
      runner = new ClaudeRunner({
        logsDir: testLogsDir,
        claudePath: '/usr/bin/claude',
      });

      await runner.resumeSession({
        sessionId: 'resume-session',
        prompt: 'Create plan',
        worktreePathOverride: '/repos/live-api',
        additionalDirs: ['/repos/sessions/plans-abc123'],
        allowEdit: true,
      });

      const bashScript = (spawn as any).mock.calls[0][1][1];

      // Edit must be in disallowedTools, Write must NOT (it's path-scoped instead)
      expect(bashScript).toContain("'--disallowedTools'");
      expect(bashScript).toMatch(/--disallowedTools'.*'[^']*Edit/);
      expect(bashScript).not.toMatch(/--disallowedTools'.*'[^']*Write/);

      // allowedTools should include path-scoped Write for plans worktree
      expect(bashScript).toContain("'--allowedTools'");
      expect(bashScript).toContain('Write(//repos/sessions/plans-abc123/**)');
      expect(bashScript).not.toContain('plans-write.sh');
    });
  });

  describe('flag summary', () => {
    it('documents all 13 flags used by ClaudeRunner', () => {
      // This test serves as documentation of all flags
      // If a flag is added/removed, this test should be updated
      const allFlags = [
        '--print',              // Non-interactive output mode
        '--verbose',            // Required for stream-json with --print
        '--output-format',      // Set to stream-json for parsing
        '--model',              // Model selection (opus/sonnet)
        '--session-id',         // Session isolation
        '--append-system-prompt', // System prompt injection
        '--dangerously-skip-permissions', // Skip permission prompts (tests only)
        '--allowedTools',       // Scoped tool permissions
        '--disallowedTools',    // Block specific tools
        '--add-dir',            // Additional directories for file access
        '--mcp-config',         // MCP server configuration
        '--max-budget-usd',     // Cost limit
        '--resume',             // Resume existing session
      ];

      expect(allFlags).toHaveLength(13);
    });
  });
});

describe('parseStreamJson edge cases', () => {
  let runner: ClaudeRunner;
  let testLogsDir: string;
  let originalApiKey: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();

    // Set dummy API key for auth module (tests mock spawn, so CLI is never actually called)
    originalApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-api-key-for-unit-tests';

    testLogsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parse-test-'));

    mockProcess.stdout = new EventEmitter();
    mockProcess.stderr = new EventEmitter();
    mockProcess.on = vi.fn();

    runner = new ClaudeRunner({
      logsDir: testLogsDir,
      claudePath: '/usr/bin/claude',
    });
  });

  afterEach(() => {
    // Restore original API key
    if (originalApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = originalApiKey;
    }

    fs.rmSync(testLogsDir, { recursive: true, force: true });
  });

  it('parses content_block_delta format', async () => {
    const chunks: StreamChunk[] = [];

    runner.startSession({
      sessionId: 'delta-test',
      worktreePath: '/repos/live-api',
      prompt: 'Test',
      app: 'live-api',
      mode: 'investigation',
    }, (chunk) => chunks.push(chunk));

    const deltaMessage = JSON.stringify({
      type: 'content_block_delta',
      delta: { text: 'Delta text' }
    });

    mockProcess.stdout.emit('data', Buffer.from(deltaMessage + '\n'));

    expect(chunks).toHaveLength(1);
    expect(chunks[0].type).toBe('text');
    expect(chunks[0].content).toBe('Delta text');
  });

  it('parses generic content field', async () => {
    const chunks: StreamChunk[] = [];

    runner.startSession({
      sessionId: 'content-test',
      worktreePath: '/repos/live-api',
      prompt: 'Test',
      app: 'live-api',
      mode: 'investigation',
    }, (chunk) => chunks.push(chunk));

    const contentMessage = JSON.stringify({
      content: 'Generic content'
    });

    mockProcess.stdout.emit('data', Buffer.from(contentMessage + '\n'));

    expect(chunks).toHaveLength(1);
    expect(chunks[0].type).toBe('text');
    expect(chunks[0].content).toBe('Generic content');
  });

  it('parses generic text field', async () => {
    const chunks: StreamChunk[] = [];

    runner.startSession({
      sessionId: 'text-field-test',
      worktreePath: '/repos/live-api',
      prompt: 'Test',
      app: 'live-api',
      mode: 'investigation',
    }, (chunk) => chunks.push(chunk));

    const textMessage = JSON.stringify({
      text: 'Generic text'
    });

    mockProcess.stdout.emit('data', Buffer.from(textMessage + '\n'));

    expect(chunks).toHaveLength(1);
    expect(chunks[0].type).toBe('text');
    expect(chunks[0].content).toBe('Generic text');
  });

  it('parses tool_result messages', async () => {
    const chunks: StreamChunk[] = [];

    runner.startSession({
      sessionId: 'tool-result-test',
      worktreePath: '/repos/live-api',
      prompt: 'Test',
      app: 'live-api',
      mode: 'investigation',
    }, (chunk) => chunks.push(chunk));

    const toolResultMessage = JSON.stringify({
      type: 'tool_result',
      content: 'File contents...'
    });

    mockProcess.stdout.emit('data', Buffer.from(toolResultMessage + '\n'));

    expect(chunks).toHaveLength(1);
    expect(chunks[0].type).toBe('tool_result');
  });

  it('ignores unrecognized message types', async () => {
    const chunks: StreamChunk[] = [];

    runner.startSession({
      sessionId: 'unknown-test',
      worktreePath: '/repos/live-api',
      prompt: 'Test',
      app: 'live-api',
      mode: 'investigation',
    }, (chunk) => chunks.push(chunk));

    const unknownMessage = JSON.stringify({
      type: 'unknown_type',
      data: { some: 'data' }
    });

    mockProcess.stdout.emit('data', Buffer.from(unknownMessage + '\n'));

    // Unknown type should not produce a chunk
    expect(chunks).toHaveLength(0);
  });
});
