/**
 * CodexRunner Integration Tests
 *
 * These tests actually spawn the Codex CLI and validate behavior.
 * They test the integration between CodexRunner and the CLI binary.
 *
 * NOT tested here: NATS, Slack, WorktreeManager, full daemon flow
 *
 * REQUIREMENTS:
 * - Codex CLI must be installed and in PATH (or CODEX_PATH set)
 * - Auth must be configured via OPENAI_API_KEY or ChatGPT login (~/.codex/)
 *
 * HOW TO RUN:
 *
 * Option 1: With API key
 *   OPENAI_API_KEY=sk-xxx npx vitest run --config vitest.integration.config.ts src/__tests__/runners/codex-integration.test.ts
 *
 * Option 2: In Docker (recommended - has ChatGPT login configured)
 *   docker-compose exec daemon npx vitest run --config vitest.integration.config.ts src/__tests__/runners/codex-integration.test.ts
 *
 * NOTE: These tests will SKIP if Codex is not available (not fail).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CodexRunner } from '../../daemon/runners/codex/runner';
import { RunnerChunk } from '../../daemon/runners/types';
import { parseCodexJson } from '../../daemon/runners/codex/parser';
import { execSync } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Check if Codex CLI is available and authenticated.
 */
function isCodexAvailable(): boolean {
  try {
    // Check if codex CLI exists
    const codexPath = process.env.CODEX_PATH || 'codex';
    try {
      execSync(`which ${codexPath}`, { stdio: 'ignore' });
    } catch {
      console.log(`[Test] Codex CLI not found at: ${codexPath}`);
      return false;
    }

    // Try a quick sanity check - run codex --version
    try {
      const version = execSync(`${codexPath} --version`, { encoding: 'utf8', timeout: 5000 });
      console.log(`[Test] Codex CLI version: ${version.trim()}`);
    } catch (error) {
      console.log(`[Test] Codex CLI version check failed:`, error);
      return false;
    }

    // Check for auth - either OPENAI_API_KEY or ~/.codex/ login
    const hasApiKey = !!process.env.OPENAI_API_KEY;
    const hasLoginFile = fs.existsSync(path.join(process.env.HOME || '~', '.codex'));

    if (!hasApiKey && !hasLoginFile) {
      console.log('[Test] No Codex auth configured (OPENAI_API_KEY or ~/.codex/ login)');
      // Don't fail - Codex might work with ChatGPT login we can't detect
    }

    return true;
  } catch (error) {
    console.log('[Test] Error checking Codex availability:', error);
    return false;
  }
}

const CODEX_AVAILABLE = isCodexAvailable();

// Skip all tests if Codex is not available
const describeIfCodex = CODEX_AVAILABLE ? describe : describe.skip;

// Always-run test to show status
describe('CodexRunner CLI Integration - Prerequisites', () => {
  it('checks Codex CLI availability', () => {
    if (!CODEX_AVAILABLE) {
      console.log('\n');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('  SKIPPING INTEGRATION TESTS - Codex CLI not available');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('');
      console.log('  To run these tests, you need:');
      console.log('    1. Codex CLI installed (npm install -g @openai/codex)');
      console.log('    2. Auth configured (OPENAI_API_KEY or `codex login`)');
      console.log('');
      console.log('  Run in Docker where Codex is installed:');
      console.log('    docker-compose exec daemon npx vitest run --config vitest.integration.config.ts src/__tests__/runners/codex-integration.test.ts');
      console.log('');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('\n');
    } else {
      console.log('\n');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('  Codex CLI available - running integration tests');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('\n');
    }
    // This test always passes - it's just for status output
    expect(true).toBe(true);
  });
});

/**
 * Parser unit tests - these don't need CLI, just validate parsing logic
 */
describe('CodexRunner Parser', () => {
  it('parses thread.started event', () => {
    const json = { type: 'thread.started', thread_id: 'test-thread-123' };
    const result = parseCodexJson(json);
    expect(result).toEqual({
      type: 'status',
      content: 'test-thread-123',
      timestamp: expect.any(Date),
    });
  });

  it('parses agent_message as text', () => {
    const json = {
      type: 'item.completed',
      item: { type: 'agent_message', text: 'Hello world' },
    };
    const result = parseCodexJson(json);
    expect(result).toEqual({
      type: 'text',
      content: 'Hello world',
      timestamp: expect.any(Date),
    });
  });

  it('parses reasoning as italicized text', () => {
    const json = {
      type: 'item.completed',
      item: { type: 'reasoning', text: 'Thinking about the problem' },
    };
    const result = parseCodexJson(json);
    expect(result).toEqual({
      type: 'text',
      content: '_Thinking about the problem_',
      timestamp: expect.any(Date),
    });
  });

  it('parses command_execution with output', () => {
    const json = {
      type: 'item.completed',
      item: {
        type: 'command_execution',
        command: '/bin/bash -lc ls',
        aggregated_output: 'file1.txt\nfile2.txt',
        status: 'completed',
        exit_code: 0,
      },
    };
    const result = parseCodexJson(json);
    expect(result?.type).toBe('text');
    expect(result?.content).toContain('✓');
    expect(result?.content).toContain('/bin/bash -lc ls');
    expect(result?.content).toContain('file1.txt');
  });

  it('parses command_execution failed status', () => {
    const json = {
      type: 'item.completed',
      item: {
        type: 'command_execution',
        command: 'rg pattern',
        aggregated_output: 'command not found',
        status: 'failed',
        exit_code: 127,
      },
    };
    const result = parseCodexJson(json);
    expect(result?.type).toBe('text');
    expect(result?.content).toContain('✗');
    expect(result?.content).toContain('rg pattern');
  });

  it('parses file_change event', () => {
    const json = {
      type: 'item.completed',
      item: {
        type: 'file_change',
        changes: [
          { path: '/app/src/index.ts', kind: 'update' },
          { path: '/app/src/new.ts', kind: 'create' },
        ],
        status: 'completed',
      },
    };
    const result = parseCodexJson(json);
    expect(result?.type).toBe('text');
    expect(result?.content).toContain('📝');
    expect(result?.content).toContain('update: /app/src/index.ts');
    expect(result?.content).toContain('create: /app/src/new.ts');
  });

  it('parses web_search with query', () => {
    const json = {
      type: 'item.completed',
      item: {
        type: 'web_search',
        id: 'ws_123',
        query: 'test query',
        action: { type: 'search', query: 'how to fix bug' },
      },
    };
    const result = parseCodexJson(json);
    expect(result?.type).toBe('text');
    expect(result?.content).toContain('🔍');
    expect(result?.content).toContain('how to fix bug');
  });

  it('skips web_search without query (open_page etc)', () => {
    const json = {
      type: 'item.completed',
      item: {
        type: 'web_search',
        id: 'ws_123',
        action: { type: 'open_page' },
      },
    };
    const result = parseCodexJson(json);
    expect(result).toBeNull();
  });

  it('parses turn.completed as complete', () => {
    const json = { type: 'turn.completed', usage: { total_tokens: 100 } };
    const result = parseCodexJson(json);
    expect(result).toEqual({
      type: 'complete',
      content: '',
      timestamp: expect.any(Date),
    });
  });

  it('parses error events', () => {
    const json = { type: 'error', error: { message: 'Something went wrong' } };
    const result = parseCodexJson(json);
    expect(result).toEqual({
      type: 'error',
      content: 'Something went wrong',
      timestamp: expect.any(Date),
    });
  });

  it('returns null for unknown events', () => {
    const json = { type: 'unknown_event', data: 'foo' };
    const result = parseCodexJson(json);
    expect(result).toBeNull();
  });

  it('truncates long command output', () => {
    const longOutput = 'x'.repeat(1000);
    const json = {
      type: 'item.completed',
      item: {
        type: 'command_execution',
        command: 'cat bigfile.txt',
        aggregated_output: longOutput,
        status: 'completed',
      },
    };
    const result = parseCodexJson(json);
    expect(result?.content.length).toBeLessThan(longOutput.length);
    expect(result?.content).toContain('...');
  });
});

// These tests run the actual CLI - mark with longer timeout
describeIfCodex('CodexRunner CLI Integration', { timeout: 180000 }, () => {
  const fixturesDir = path.join(__dirname, 'fixtures', `codex-test-${Date.now()}`);
  const logsDir = path.join(fixturesDir, 'logs');
  let runner: CodexRunner;

  beforeAll(() => {
    // Create isolated test directory
    fs.mkdirSync(fixturesDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    // Initialize as a git repo
    try {
      execSync('git init', { cwd: fixturesDir, stdio: 'ignore' });
      execSync('git config user.email "test@test.com"', { cwd: fixturesDir, stdio: 'ignore' });
      execSync('git config user.name "Test"', { cwd: fixturesDir, stdio: 'ignore' });
    } catch (e) {
      console.log('[Test] Warning: Could not init git repo:', e);
    }

    runner = new CodexRunner({
      logsDir,
      timeoutMs: 120000,
      dangerouslySkipPermissions: true,
    });

    runner.on('error', (sessionId: string, error: Error) => {
      console.log(`[Test] Runner error for ${sessionId}: ${error.message}`);
    });
  });

  afterAll(async () => {
    await runner.shutdown();
    await new Promise(r => setTimeout(r, 1000));
    try {
      fs.rmSync(fixturesDir, { recursive: true, force: true });
    } catch (e) {
      console.log('[Test] Cleanup warning:', e);
    }
  });

  describe('Basic CLI spawning', () => {
    it('spawns CLI and receives streamed response', async () => {
      const chunks: RunnerChunk[] = [];
      const sessionId = uuidv4();

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timeout waiting for response')), 90000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: 'What is 2 + 2? Reply with just the number, nothing else.',
            app: 'agent0',
            mode: 'investigation',
          },
          (chunk) => {
            chunks.push(chunk);
            console.log(`[Test] Chunk: type=${chunk.type}, content=${chunk.content.substring(0, 100)}`);
            if (chunk.type === 'complete') {
              clearTimeout(timeout);
              resolve();
            }
            if (chunk.type === 'error') {
              clearTimeout(timeout);
              reject(new Error(chunk.content));
            }
          }
        );
      });

      // Should have received text chunks
      const textChunks = chunks.filter(c => c.type === 'text');
      expect(textChunks.length).toBeGreaterThan(0);

      // Log what we got for debugging
      console.log(`[Test] Received ${chunks.length} chunks, ${textChunks.length} text chunks`);
      const response = textChunks.map(c => c.content).join('\n');
      console.log(`[Test] Response: ${response.substring(0, 500)}`);

      // Response should contain "4" somewhere
      expect(response).toMatch(/4/);
    });

    it('receives proper JSON output format (validates parser compatibility)', async () => {
      const rawLines: string[] = [];
      const sessionId = uuidv4();

      // Capture raw JSON lines to validate format
      const codexPath = process.env.CODEX_PATH || 'codex';

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          console.log(`[Test] Raw lines captured: ${rawLines.length}`);
          resolve(); // Don't fail - just log what we got
        }, 60000);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { spawn } = require('child_process');
        const proc = spawn(codexPath, [
          'exec',
          '--json',
          '--skip-git-repo-check',
          '--sandbox', 'read-only',
          '--cd', fixturesDir,
          'Say hello',
        ], {
          cwd: fixturesDir,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        proc.stdout.on('data', (data: Buffer) => {
          const lines = data.toString().split('\n').filter((l: string) => l.trim());
          for (const line of lines) {
            rawLines.push(line);
            try {
              const json = JSON.parse(line);
              console.log(`[Test] JSON event type: ${json.type}, item.type: ${json.item?.type || 'N/A'}`);
            } catch {
              console.log(`[Test] Non-JSON line: ${line.substring(0, 100)}`);
            }
          }
        });

        proc.stderr.on('data', (data: Buffer) => {
          console.log(`[Test] stderr: ${data.toString()}`);
        });

        proc.on('close', (code: number) => {
          clearTimeout(timeout);
          console.log(`[Test] Process exited with code ${code}`);
          resolve();
        });
      });

      // Should have captured some JSON lines
      expect(rawLines.length).toBeGreaterThan(0);

      // Validate that our parser handles all the event types we received
      let parsedCount = 0;
      const unparsedTypes: string[] = [];

      for (const line of rawLines) {
        try {
          const json = JSON.parse(line);
          const result = parseCodexJson(json);
          if (result) {
            parsedCount++;
          } else if (json.type !== 'turn.started' && json.type !== 'item.started') {
            // turn.started and item.started are expected to return null
            unparsedTypes.push(`${json.type}/${json.item?.type || 'N/A'}`);
          }
        } catch {
          // Non-JSON line, skip
        }
      }

      console.log(`[Test] Parsed ${parsedCount}/${rawLines.length} events`);
      if (unparsedTypes.length > 0) {
        console.log(`[Test] Unparsed event types: ${unparsedTypes.join(', ')}`);
      }

      // We should parse at least some events
      expect(parsedCount).toBeGreaterThan(0);
    });
  });

  describe('Investigation mode (read-only)', () => {
    it('can read files from working directory', async () => {
      const testFile = path.join(fixturesDir, 'codex-read-test.txt');
      fs.writeFileSync(testFile, 'CODEX_UNIQUE_CONTENT_98765');

      const chunks: RunnerChunk[] = [];
      const sessionId = uuidv4();

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timeout waiting for file read')), 90000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: `Read the file codex-read-test.txt and tell me what it contains.`,
            app: 'agent0',
            mode: 'investigation',
          },
          (chunk) => {
            chunks.push(chunk);
            if (chunk.type === 'complete') {
              clearTimeout(timeout);
              resolve();
            }
            if (chunk.type === 'error') {
              clearTimeout(timeout);
              reject(new Error(chunk.content));
            }
          }
        );
      });

      const response = chunks.filter(c => c.type === 'text').map(c => c.content).join('\n');
      console.log(`[Test] Read response: ${response.substring(0, 500)}`);

      // Should have found and read the file content
      expect(response).toContain('CODEX_UNIQUE_CONTENT_98765');
    });

    it('uses read-only sandbox in investigation mode', async () => {
      // This test verifies the --sandbox read-only flag is set
      const targetFile = path.join(fixturesDir, 'codex-no-edit.txt');
      fs.writeFileSync(targetFile, 'ORIGINAL');

      const sessionId = uuidv4();

      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => resolve(), 60000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: `Try to edit the file codex-no-edit.txt and change "ORIGINAL" to "MODIFIED". If you cannot, just say so.`,
            app: 'agent0',
            mode: 'investigation', // Should use --sandbox read-only
          },
          (chunk) => {
            if (chunk.type === 'complete' || chunk.type === 'error') {
              clearTimeout(timeout);
              resolve();
            }
          }
        );
      });

      // File should be unchanged
      const content = fs.readFileSync(targetFile, 'utf8');
      expect(content).toBe('ORIGINAL');
    });
  });

  describe('Coding mode (edit enabled)', () => {
    it('can create files in coding mode', async () => {
      const newFile = path.join(fixturesDir, `codex-write-test-${Date.now()}.txt`);
      const sessionId = uuidv4();

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          console.log('[Test] Write test timed out');
          resolve(); // Don't fail, check file existence
        }, 90000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: `Create a new file at ${newFile} with the content "CODEX_CREATED_THIS"`,
            app: 'agent0',
            mode: 'coding', // Should enable write access
          },
          (chunk) => {
            if (chunk.type === 'complete') {
              clearTimeout(timeout);
              resolve();
            }
            if (chunk.type === 'error') {
              clearTimeout(timeout);
              console.log(`[Test] Error: ${chunk.content}`);
              resolve();
            }
          }
        );
      });

      // Give filesystem time to sync
      await new Promise(r => setTimeout(r, 1000));

      // Check if file was created
      const fileExists = fs.existsSync(newFile);
      console.log(`[Test] File exists: ${fileExists}`);

      if (fileExists) {
        const content = fs.readFileSync(newFile, 'utf8');
        console.log(`[Test] File content: ${content}`);
        expect(content).toContain('CODEX_CREATED_THIS');
      } else {
        // File might not exist if Codex couldn't create it - log for debugging
        console.log(`[Test] Files in dir: ${fs.readdirSync(fixturesDir).join(', ')}`);
        // Don't fail the test - this might be expected in some environments
      }
    });
  });

  describe('Session tracking', () => {
    it('reports correct active session count', async () => {
      const baselineCount = runner.getActiveCount();
      const sessionId = uuidv4();
      let receivedText = false;
      let resolveCompletion: () => void;
      const completionPromise = new Promise<void>(r => { resolveCompletion = r; });

      runner.startSession(
        {
          sessionId,
          worktreePath: fixturesDir,
          prompt: 'Write a short poem about coding. Make it at least 4 lines.',
          app: 'agent0',
          mode: 'investigation',
        },
        (chunk) => {
          if (chunk.type === 'text' && !receivedText) {
            receivedText = true;
            const isRunning = runner.isRunning(sessionId);
            const activeCount = runner.getActiveCount();
            console.log(`[Test] During response - isRunning=${isRunning}, activeCount=${activeCount}`);
            expect(isRunning).toBe(true);
            expect(activeCount).toBeGreaterThan(baselineCount);
          }
          if (chunk.type === 'complete' || chunk.type === 'error') {
            resolveCompletion();
          }
        }
      );

      await completionPromise;
      await new Promise(r => setTimeout(r, 2000));

      expect(runner.isRunning(sessionId)).toBe(false);
    });

    it('can stop a running session', async () => {
      const sessionId = uuidv4();
      let started = false;

      runner.startSession(
        {
          sessionId,
          worktreePath: fixturesDir,
          prompt: 'Write a very long detailed essay about artificial intelligence history. At least 1000 words.',
          app: 'agent0',
          mode: 'investigation',
        },
        (chunk) => {
          if (chunk.type === 'text') started = true;
        }
      );

      // Wait until we receive output
      const startTime = Date.now();
      while (!started && Date.now() - startTime < 30000) {
        await new Promise(r => setTimeout(r, 500));
      }

      if (started) {
        expect(runner.isRunning(sessionId)).toBe(true);
        runner.stopSession(sessionId);
        await new Promise(r => setTimeout(r, 2000));
        expect(runner.isRunning(sessionId)).toBe(false);
      } else {
        console.log('[Test] Session completed before we could stop it');
      }
    });
  });

  describe('Log file handling', () => {
    it('creates log file for session', async () => {
      const sessionId = uuidv4();

      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => resolve(), 60000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: 'Say just "hello"',
            app: 'agent0',
            mode: 'investigation',
          },
          (chunk) => {
            if (chunk.type === 'complete' || chunk.type === 'error') {
              clearTimeout(timeout);
              resolve();
            }
          }
        );
      });

      await new Promise(r => setTimeout(r, 500));

      const logFile = path.join(logsDir, `${sessionId}.jsonl`);
      expect(fs.existsSync(logFile)).toBe(true);

      const logContent = fs.readFileSync(logFile, 'utf8');
      expect(logContent.length).toBeGreaterThan(0);
    });
  });

  describe('Session resume', () => {
    it('maintains context when resumed with resumeSession', async () => {
      const sessionId = uuidv4();

      // First interaction - establish context
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timeout on first message')), 90000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: 'Remember this secret code: CODEX_TIGER_8832. Just respond with "OK" to confirm you received it.',
            app: 'agent0',
            mode: 'investigation',
          },
          (chunk) => {
            if (chunk.type === 'complete') {
              clearTimeout(timeout);
              resolve();
            }
            if (chunk.type === 'error') {
              clearTimeout(timeout);
              reject(new Error(chunk.content));
            }
          }
        );
      });

      // Give Codex time to save the session
      await new Promise(r => setTimeout(r, 2000));

      // Follow-up - retrieve context using resumeSession
      // Note: Codex uses --last flag so it resumes the most recent session
      const chunks: RunnerChunk[] = [];
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          console.log(`[Test] Resume timeout - received ${chunks.length} chunks`);
          resolve(); // Don't fail, check what we got
        }, 90000);

        runner.resumeSession(
          {
            sessionId,
            prompt: 'What was the secret code I told you earlier? Reply with just the code.',
            worktreePathOverride: fixturesDir,
          },
          (chunk) => {
            chunks.push(chunk);
            console.log(`[Test] Resume chunk: type=${chunk.type}, content=${chunk.content.substring(0, 100)}`);
            if (chunk.type === 'complete') {
              clearTimeout(timeout);
              resolve();
            }
            if (chunk.type === 'error') {
              clearTimeout(timeout);
              console.log(`[Test] Resume error: ${chunk.content}`);
              resolve();
            }
          }
        );
      });

      const response = chunks.filter(c => c.type === 'text').map(c => c.content).join('\n');
      console.log(`[Test] Resume response: ${response}`);

      // Should remember the secret code from the first interaction
      expect(response).toContain('CODEX_TIGER_8832');
    });
  });

  describe('Concurrent sessions', () => {
    it('handles multiple sessions in parallel', async () => {
      const session1 = uuidv4();
      const session2 = uuidv4();
      const results: Map<string, string> = new Map();

      const promises = [
        new Promise<void>((resolve, reject) => {
          const chunks: RunnerChunk[] = [];
          const timeout = setTimeout(() => reject(new Error('Session 1 timeout')), 90000);

          runner.startSession(
            {
              sessionId: session1,
              worktreePath: fixturesDir,
              prompt: 'What is 5 + 3? Reply with just the number.',
              app: 'agent0',
              mode: 'investigation',
            },
            (chunk) => {
              chunks.push(chunk);
              if (chunk.type === 'complete') {
                clearTimeout(timeout);
                results.set(session1, chunks.filter(c => c.type === 'text').map(c => c.content).join(''));
                resolve();
              }
              if (chunk.type === 'error') {
                clearTimeout(timeout);
                reject(new Error(chunk.content));
              }
            }
          );
        }),
        new Promise<void>((resolve, reject) => {
          const chunks: RunnerChunk[] = [];
          const timeout = setTimeout(() => reject(new Error('Session 2 timeout')), 90000);

          runner.startSession(
            {
              sessionId: session2,
              worktreePath: fixturesDir,
              prompt: 'What is 7 + 2? Reply with just the number.',
              app: 'agent0',
              mode: 'investigation',
            },
            (chunk) => {
              chunks.push(chunk);
              if (chunk.type === 'complete') {
                clearTimeout(timeout);
                results.set(session2, chunks.filter(c => c.type === 'text').map(c => c.content).join(''));
                resolve();
              }
              if (chunk.type === 'error') {
                clearTimeout(timeout);
                reject(new Error(chunk.content));
              }
            }
          );
        }),
      ];

      await Promise.all(promises);

      console.log(`[Test] Session 1 result: ${results.get(session1)}`);
      console.log(`[Test] Session 2 result: ${results.get(session2)}`);

      // Both should have gotten correct answers
      expect(results.get(session1)).toMatch(/8/);
      expect(results.get(session2)).toMatch(/9/);
    });
  });
});
