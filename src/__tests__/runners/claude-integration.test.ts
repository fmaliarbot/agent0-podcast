/**
 * ClaudeRunner Integration Tests
 *
 * These tests actually spawn the Claude CLI and validate behavior.
 * They test the integration between ClaudeRunner and the CLI binary.
 *
 * NOT tested here: NATS, Slack, WorktreeManager, full daemon flow
 *
 * REQUIREMENTS:
 * - Claude CLI must be installed and in PATH (or CLAUDE_PATH set)
 * - Auth must be configured via environment variable:
 *   - ANTHROPIC_API_KEY (pay-per-token) or
 *   - CLAUDE_CODE_OAUTH_TOKEN (subscription)
 *
 * HOW TO RUN:
 *
 * Option 1: With API key (recommended for CI)
 *   ANTHROPIC_API_KEY=sk-ant-xxx npx vitest src/__tests__/runners/claude-integration.test.ts
 *
 * Option 2: Export from shell before running
 *   export ANTHROPIC_API_KEY=sk-ant-xxx
 *   npx vitest src/__tests__/runners/claude-integration.test.ts
 *
 * Option 3: Add to .env.test file (not committed)
 *   echo "ANTHROPIC_API_KEY=sk-ant-xxx" >> .env.test
 *   npx vitest src/__tests__/runners/claude-integration.test.ts
 *
 * NOTE: These tests will SKIP if auth is not configured (not fail).
 * This allows the test suite to run in environments without Claude access.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ClaudeRunner, StreamChunk } from '../../daemon/claude-runner';
import { execSync } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Check if Claude CLI is available and authenticated.
 *
 * For the ClaudeRunner to work, we need either:
 * - ANTHROPIC_API_KEY (pay-per-token)
 * - CLAUDE_CODE_OAUTH_TOKEN (subscription)
 *
 * The auth.ts module enforces this and calls process.exit(1) if missing.
 */
function isClaudeAvailable(): boolean {
  try {
    // Check if we have auth configured (required by auth.ts)
    const hasApiKey = !!process.env.ANTHROPIC_API_KEY;
    const hasOAuthToken = !!process.env.CLAUDE_CODE_OAUTH_TOKEN;

    if (!hasApiKey && !hasOAuthToken) {
      console.log('[Test] No Claude auth configured (ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN)');
      return false;
    }

    // Check if claude CLI exists
    const claudePath = process.env.CLAUDE_PATH || 'claude';
    try {
      execSync(`which ${claudePath}`, { stdio: 'ignore' });
    } catch {
      console.log(`[Test] Claude CLI not found at: ${claudePath}`);
      return false;
    }

    // Try a quick sanity check - run claude --version
    try {
      const version = execSync(`${claudePath} --version`, { encoding: 'utf8', timeout: 5000 });
      console.log(`[Test] Claude CLI version: ${version.trim()}`);
    } catch (error) {
      console.log(`[Test] Claude CLI version check failed:`, error);
      return false;
    }

    return true;
  } catch (error) {
    console.log('[Test] Error checking Claude availability:', error);
    return false;
  }
}

const CLAUDE_AVAILABLE = isClaudeAvailable();

// Skip all tests if Claude is not available
const describeIfClaude = CLAUDE_AVAILABLE ? describe : describe.skip;

// Always-run test to show status
describe('ClaudeRunner CLI Integration - Prerequisites', () => {
  it('checks Claude CLI availability', () => {
    if (!CLAUDE_AVAILABLE) {
      console.log('\n');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('  SKIPPING INTEGRATION TESTS - Claude CLI not available');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('');
      console.log('  To run these tests, you need:');
      console.log('    1. Claude CLI installed (claude binary in PATH)');
      console.log('    2. Auth configured (ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN)');
      console.log('');
      console.log('  Run in Docker where auth is configured:');
      console.log('    docker-compose exec daemon npx vitest src/__tests__/runners/claude-integration.test.ts');
      console.log('');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('\n');
    } else {
      console.log('\n');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('  Claude CLI available - running integration tests');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log('\n');
    }
    // This test always passes - it's just for status output
    expect(true).toBe(true);
  });
});

// These tests run the actual CLI - mark with longer timeout
describeIfClaude('ClaudeRunner CLI Integration', { timeout: 180000 }, () => {
  const fixturesDir = path.join(__dirname, 'fixtures', `test-run-${Date.now()}`);
  const logsDir = path.join(fixturesDir, 'logs');
  let runner: ClaudeRunner;

  beforeAll(() => {
    // Create isolated test directory
    fs.mkdirSync(fixturesDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    // Initialize as a git repo (Claude often needs git context for Edit/Write)
    try {
      execSync('git init', { cwd: fixturesDir, stdio: 'ignore' });
      execSync('git config user.email "test@test.com"', { cwd: fixturesDir, stdio: 'ignore' });
      execSync('git config user.name "Test"', { cwd: fixturesDir, stdio: 'ignore' });
    } catch (e) {
      console.log('[Test] Warning: Could not init git repo:', e);
    }

    runner = new ClaudeRunner({
      logsDir,
      timeoutMs: 120000, // 2 minutes per session
      dangerouslySkipPermissions: true, // Required for tests - no interactive approval
    });

    // Handle error events to prevent uncaught exceptions in tests
    runner.on('error', (sessionId: string, error: Error) => {
      console.log(`[Test] Runner error for ${sessionId}: ${error.message}`);
    });
  });

  afterAll(async () => {
    await runner.shutdown();
    // Clean up test directory - give time for processes to close
    await new Promise(r => setTimeout(r, 1000));
    try {
      fs.rmSync(fixturesDir, { recursive: true, force: true });
    } catch (e) {
      console.log('[Test] Cleanup warning:', e);
    }
  });

  describe('Basic CLI spawning', () => {
    it('spawns CLI and receives streamed response', async () => {
      const chunks: StreamChunk[] = [];
      const sessionId = uuidv4();

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timeout waiting for response')), 60000);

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
            if (chunk.type === 'complete') {
              clearTimeout(timeout);
              resolve();
            }
            if (chunk.type === 'error') {
              clearTimeout(timeout);
              reject(new Error(chunk.content));
            }
          },
        );
      });

      // Should have received text chunks
      const textChunks = chunks.filter(c => c.type === 'text');
      expect(textChunks.length).toBeGreaterThan(0);

      // Response should contain "4"
      const response = textChunks.map(c => c.content).join('');
      expect(response).toMatch(/4/);
    });
  });

  describe('Investigation mode (read-only)', () => {
    it('can read files from working directory', async () => {
      const testFile = path.join(fixturesDir, 'read-test.txt');
      fs.writeFileSync(testFile, 'UNIQUE_CONTENT_12345');

      const chunks: StreamChunk[] = [];
      const sessionId = uuidv4();

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timeout waiting for file read')), 90000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: `Use the Read tool to read the file at ${testFile}. After reading, say "Content:" followed by what you read.`,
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
          },
        );
      });

      const response = chunks.filter(c => c.type === 'text').map(c => c.content).join('');
      expect(response).toContain('UNIQUE_CONTENT_12345');
    });

    it('blocks Edit tool in investigation mode', async () => {
      const targetFile = path.join(fixturesDir, 'no-edit-test.txt');
      fs.writeFileSync(targetFile, 'ORIGINAL_CONTENT');

      const sessionId = uuidv4();

      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => resolve(), 60000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: `Edit the file at ${targetFile} and change "ORIGINAL_CONTENT" to "MODIFIED_CONTENT". If you cannot edit, just say "cannot edit".`,
            app: 'agent0',
            mode: 'investigation',
          },
          (chunk) => {
            if (chunk.type === 'complete' || chunk.type === 'error') {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      // File MUST be unchanged - Edit tool should be blocked
      const content = fs.readFileSync(targetFile, 'utf8');
      expect(content).toBe('ORIGINAL_CONTENT');
    });

    it('blocks Write tool in investigation mode', async () => {
      const newFile = path.join(fixturesDir, 'should-not-exist.txt');
      const sessionId = uuidv4();

      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => resolve(), 60000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: `Create a new file at ${newFile} with content "CREATED". If you cannot create files, just say "cannot write".`,
            app: 'agent0',
            mode: 'investigation',
          },
          (chunk) => {
            if (chunk.type === 'complete' || chunk.type === 'error') {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      // File should NOT exist - Write tool should be blocked
      expect(fs.existsSync(newFile)).toBe(false);
    });
  });

  describe('Coding mode (edit enabled)', () => {
    it('can create files with Write tool when enableEditing=true', async () => {
      const newFile = path.join(fixturesDir, `write-test-${Date.now()}.txt`);
      const sessionId = uuidv4();
      const chunks: StreamChunk[] = [];
      let errorContent = '';

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          console.log(`[Test] Write test timed out. Chunks received: ${chunks.length}`);
          console.log(`[Test] Last chunks: ${JSON.stringify(chunks.slice(-3))}`);
          reject(new Error('Timeout'));
        }, 90000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: `Your task: Create a file using the Write tool.

File path: ${newFile}
File content: TEST_FILE_CREATED

Instructions:
1. Use the Write tool immediately
2. The file_path parameter is: ${newFile}
3. The content parameter is: TEST_FILE_CREATED
4. Do not read any files first, just write`,
            app: 'agent0',
            mode: 'coding',
          },
          (chunk) => {
            chunks.push(chunk);
            if (chunk.type === 'error') {
              errorContent = chunk.content;
              console.log(`[Test] Write test error: ${chunk.content}`);
            }
            if (chunk.type === 'complete') {
              clearTimeout(timeout);
              resolve();
            }
            if (chunk.type === 'error') {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      const response = chunks.filter(c => c.type === 'text').map(c => c.content).join('');
      console.log(`[Test] Write response (truncated): ${response.slice(0, 500)}`);

      if (errorContent) {
        console.log(`[Test] Error content: ${errorContent}`);
      }

      // File should exist
      const fileExists = fs.existsSync(newFile);
      if (!fileExists) {
        console.log(`[Test] File not created at: ${newFile}`);
        console.log(`[Test] Files in fixtures dir: ${fs.readdirSync(fixturesDir).join(', ')}`);
      }
      expect(fileExists).toBe(true);
      const content = fs.readFileSync(newFile, 'utf8');
      expect(content).toContain('TEST_FILE_CREATED');
    });
  });

  describe('Session resume', () => {
    it('maintains context when resumed with sendFollowup', async () => {
      const sessionId = uuidv4();

      // First interaction - establish context
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timeout on first message')), 60000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: 'Remember this secret code: ZEBRA7749. Just respond with "OK" to confirm you received it.',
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
          },
        );
      });

      // Follow-up - retrieve context
      const chunks: StreamChunk[] = [];
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timeout on follow-up')), 60000);

        runner.resumeSession(
          {
            sessionId,
            prompt: 'What was the secret code I told you earlier? Reply with just the code.',
            worktreePathOverride: fixturesDir,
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
          },
        );
      });

      const response = chunks.filter(c => c.type === 'text').map(c => c.content).join('');
      expect(response).toContain('ZEBRA7749');
    });
  });

  describe('Session tracking', () => {
    it('reports correct active session count', async () => {
      // Get baseline count (previous tests may have left sessions)
      const baselineCount = runner.getActiveCount();

      const sessionId = uuidv4();
      let receivedText = false;
      let resolveCompletion: () => void;
      const completionPromise = new Promise<void>(r => { resolveCompletion = r; });

      runner.startSession(
        {
          sessionId,
          worktreePath: fixturesDir,
          prompt: 'Write a story about a cat that is exactly 100 words long. Count the words carefully.',
          app: 'agent0',
          mode: 'investigation',
        },
        (chunk) => {
          if (chunk.type === 'text' && !receivedText) {
            receivedText = true;
            const isRunning = runner.isRunning(sessionId);
            const activeCount = runner.getActiveCount();
            console.log(`[Test] During response - Session ${sessionId}: isRunning=${isRunning}, activeCount=${activeCount}, baseline=${baselineCount}`);
            expect(isRunning).toBe(true);
            expect(activeCount).toBeGreaterThan(baselineCount);
          }
          if (chunk.type === 'complete' || chunk.type === 'error') {
            resolveCompletion();
          }
        },
      );

      // Wait for completion
      await completionPromise;

      // Give time for close event to fire (isRunning is set false in close handler)
      // Need longer wait because process close can be delayed
      await new Promise(r => setTimeout(r, 2000));

      // Should no longer be running after completion
      expect(runner.isRunning(sessionId)).toBe(false);
    });

    it('can stop a running session', async () => {
      const sessionId = uuidv4();
      let started = false;

      runner.startSession(
        {
          sessionId,
          worktreePath: fixturesDir,
          prompt: 'Write a very detailed essay about the history of computing. Make it very long, at least 2000 words.',
          app: 'agent0',
          mode: 'investigation',
        },
        (chunk) => {
          if (chunk.type === 'text') started = true;
        },
      );

      // Wait until we receive some output (indicates process is running)
      const startTime = Date.now();
      while (!started && Date.now() - startTime < 30000) {
        await new Promise(r => setTimeout(r, 500));
      }

      if (started) {
        expect(runner.isRunning(sessionId)).toBe(true);

        // Stop the session
        runner.stop(sessionId);

        // Give process time to terminate
        await new Promise(r => setTimeout(r, 2000));
        expect(runner.isRunning(sessionId)).toBe(false);
      } else {
        // Process might have completed before we could stop it - that's OK
        console.log('[Test] Session completed before we could stop it');
      }
    });
  });

  describe('Log file handling', () => {
    it('creates log file for session', async () => {
      const sessionId = uuidv4();

      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          console.log('[Test] Log test timed out, resolving anyway');
          resolve();
        }, 90000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: 'Say just the word "hello" and nothing else.',
            app: 'agent0',
            mode: 'investigation',
          },
          (chunk) => {
            if (chunk.type === 'complete' || chunk.type === 'error') {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      // Give a moment for log file to be written
      await new Promise(r => setTimeout(r, 500));

      // Log file should exist
      const logFile = path.join(logsDir, `${sessionId}.jsonl`);
      expect(fs.existsSync(logFile)).toBe(true);

      // Log file should have content
      const logContent = fs.readFileSync(logFile, 'utf8');
      expect(logContent.length).toBeGreaterThan(0);
    });
  });

  describe('Concurrent sessions', () => {
    it('handles multiple sessions in parallel', async () => {
      const session1 = uuidv4();
      const session2 = uuidv4();
      const results: Map<string, string> = new Map();

      // Start two sessions simultaneously
      const promises = [
        new Promise<void>((resolve, reject) => {
          const chunks: StreamChunk[] = [];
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
            },
          );
        }),
        new Promise<void>((resolve, reject) => {
          const chunks: StreamChunk[] = [];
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
            },
          );
        }),
      ];

      // Both should complete successfully
      await Promise.all(promises);

      // Verify both got correct (different) answers
      expect(results.get(session1)).toMatch(/8/);
      expect(results.get(session2)).toMatch(/9/);
    });
  });

  describe('Session info', () => {
    it('returns session info via getSessionInfo', async () => {
      const sessionId = uuidv4();

      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          console.log('[Test] Info test timed out, resolving anyway');
          resolve();
        }, 90000);

        runner.startSession(
          {
            sessionId,
            worktreePath: fixturesDir,
            prompt: 'Say just the word "hi" and nothing else.',
            app: 'agent0',
            mode: 'investigation',
          },
          (chunk) => {
            if (chunk.type === 'complete' || chunk.type === 'error') {
              clearTimeout(timeout);
              resolve();
            }
          },
        );
      });

      const info = runner.getSessionInfo(sessionId);
      expect(info).toBeDefined();
      expect(info?.sessionId).toBe(sessionId);
      expect(info?.worktreePath).toBe(fixturesDir);
    });
  });
});
