/**
 * E2E Test Helpers
 *
 * Utilities for interacting with NATS for E2E testing.
 * Global setup (setup.ts) handles starting NATS and daemon.
 */

import { spawn, ChildProcess } from 'child_process';
import { createNATSClient, Topics, NATSClient } from '../../nats/index.js';
import type { CoordinatorStatusUpdate, CodeChangeApproval, ParallelImplementation } from '../../nats/types.js';
import { v4 as uuidv4 } from 'uuid';
import { testConfig } from './setup.js';

const PROJECT_ROOT = process.cwd();

export interface DaemonProcess {
  process: ChildProcess;
  kill: () => void;
  output: string[];
  errors: string[];
}

export interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  duration: number;
}

export interface StatusCollector {
  statuses: CoordinatorStatusUpdate[];
  waitForStatus: (status: string, timeout?: number) => Promise<CoordinatorStatusUpdate>;
  waitForMultiModelCompletion: (timeout?: number) => Promise<CoordinatorStatusUpdate>;
  getLatest: () => CoordinatorStatusUpdate | undefined;
}

/**
 * Start the daemon process with optional environment overrides.
 */
export async function startDaemon(env: Record<string, string> = {}): Promise<DaemonProcess> {
  const output: string[] = [];
  const errors: string[] = [];

  const daemonProcess = spawn('npx', ['ts-node', 'src/daemon/index.ts'], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      LINEAR_MOCK_MODE: 'true', // Default to mock mode for E2E tests
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  daemonProcess.stdout?.on('data', (data) => {
    const line = data.toString();
    output.push(line);
    if (process.env.E2E_DEBUG) {
      console.log('[DAEMON]', line.trim());
    }
  });

  daemonProcess.stderr?.on('data', (data) => {
    const line = data.toString();
    errors.push(line);
    if (process.env.E2E_DEBUG) {
      console.error('[DAEMON ERR]', line.trim());
    }
  });

  return {
    process: daemonProcess,
    kill: () => {
      daemonProcess.kill('SIGTERM');
    },
    output,
    errors,
  };
}

/**
 * Wait for daemon to be ready by checking for specific output.
 */
export async function waitForDaemonReady(
  daemon: DaemonProcess,
  timeout = 30000
): Promise<void> {
  const startTime = Date.now();

  return new Promise((resolve, reject) => {
    const checkReady = () => {
      const allOutput = daemon.output.join('');
      if (allOutput.includes('Daemon is ready')) {
        resolve();
        return;
      }

      if (Date.now() - startTime > timeout) {
        reject(new Error(`Daemon did not become ready within ${timeout}ms`));
        return;
      }

      setTimeout(checkReady, 100);
    };

    checkReady();
  });
}

/**
 * Run a CLI command and capture output.
 */
export async function runCli(
  script: string,
  args: string[],
  options: { timeout?: number; input?: string } = {}
): Promise<CliResult> {
  const { timeout = 120000, input } = options;
  const startTime = Date.now();

  return new Promise((resolve) => {
    const child = spawn('npx', ['ts-node', `src/cli/${script}`, ...args], {
      cwd: PROJECT_ROOT,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (data) => {
      stdout += data.toString();
      if (process.env.E2E_DEBUG) {
        console.log('[CLI]', data.toString().trim());
      }
    });

    child.stderr?.on('data', (data) => {
      stderr += data.toString();
      if (process.env.E2E_DEBUG) {
        console.error('[CLI ERR]', data.toString().trim());
      }
    });

    if (input) {
      child.stdin?.write(input);
      child.stdin?.end();
    }

    const timeoutId = setTimeout(() => {
      child.kill('SIGTERM');
    }, timeout);

    child.on('close', (code) => {
      clearTimeout(timeoutId);
      resolve({
        exitCode: code,
        stdout,
        stderr,
        duration: Date.now() - startTime,
      });
    });
  });
}

/**
 * Create a status collector that subscribes to status updates for a request.
 */
export async function createStatusCollector(
  nats: NATSClient,
  requestId: string
): Promise<StatusCollector> {
  const statuses: CoordinatorStatusUpdate[] = [];
  const waiters: Array<{ status: string; resolve: (s: CoordinatorStatusUpdate) => void }> = [];

  /**
   * Check if multi-model completion is satisfied (all implementations have finished)
   */
  const isMultiModelComplete = (status: CoordinatorStatusUpdate): boolean => {
    if (!status.isMultiModel || !status.implementations) return false;
    // All implementations must be completed or failed, and at least one has a prUrl
    return status.implementations.every(
      impl => impl.status === 'completed' || impl.status === 'failed'
    ) && status.implementations.some(impl => impl.prUrl);
  };

  await nats.subscribe<CoordinatorStatusUpdate>(
    Topics.codeChangeCoordinatorStatus(requestId),
    (status) => {
      statuses.push(status);

      // Check if any waiters are satisfied
      for (let i = waiters.length - 1; i >= 0; i--) {
        // Special handling for multi-model completion waiter
        if (waiters[i].status === '__multimodel_completion__') {
          if (isMultiModelComplete(status)) {
            waiters[i].resolve(status);
            waiters.splice(i, 1);
          }
        } else if (waiters[i].status === status.status) {
          waiters[i].resolve(status);
          waiters.splice(i, 1);
        }
      }
    }
  );

  return {
    statuses,
    waitForStatus: (status: string, timeout = 60000) => {
      // Check if already received
      const existing = statuses.find((s) => s.status === status);
      if (existing) {
        return Promise.resolve(existing);
      }

      return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          reject(new Error(`Timeout waiting for status: ${status}`));
        }, timeout);

        waiters.push({
          status,
          resolve: (s) => {
            clearTimeout(timeoutId);
            resolve(s);
          },
        });
      });
    },
    /**
     * Wait for multi-model completion: all implementations have finished (prUrl set)
     * In multi-model mode, status stays at 'executing' until user selects an implementation.
     * This method waits for all implementations to complete (have prUrl).
     */
    waitForMultiModelCompletion: (timeout = 2100000) => {
      // Check if already complete
      const existing = statuses.find(isMultiModelComplete);
      if (existing) {
        return Promise.resolve(existing);
      }

      return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          const latest = statuses[statuses.length - 1];
          const implInfo = latest?.implementations
            ? latest.implementations.map(i => `${i.provider}: ${i.status} (${i.prUrl || 'no PR'})`).join(', ')
            : 'no implementations';
          reject(new Error(`Timeout waiting for multi-model completion. Last status: ${latest?.status}, implementations: ${implInfo}`));
        }, timeout);

        // Add a special waiter that checks for multi-model completion
        const checkOnUpdate = (status: CoordinatorStatusUpdate) => {
          if (isMultiModelComplete(status)) {
            clearTimeout(timeoutId);
            resolve(status);
            return true;
          }
          return false;
        };

        // Check future updates by adding a listener
        const originalHandler = nats.subscribe;
        // Since we already subscribed, we'll check in the existing callback
        // by pushing a special waiter with 'multimodel' as status
        waiters.push({
          status: '__multimodel_completion__',
          resolve: (s) => {
            if (isMultiModelComplete(s)) {
              clearTimeout(timeoutId);
              resolve(s);
            }
          },
        });
      });
    },
    getLatest: () => statuses[statuses.length - 1],
  };
}

/**
 * Send an approval/rejection for a code change request.
 */
export async function sendApproval(
  nats: NATSClient,
  requestId: string,
  approved: boolean,
  comment?: string
): Promise<void> {
  const approval: CodeChangeApproval = {
    coordinatorId: requestId,
    approved,
    slackUserId: 'e2e-test',
    comment,
    timestamp: new Date().toISOString(),
  };

  await nats.publish(Topics.codeChangeApproval(requestId), approval);
}

/**
 * Generate a unique request ID for testing.
 */
export function generateRequestId(): string {
  return uuidv4();
}

/**
 * Sleep for a specified duration.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Check if a NATS server is available.
 * Defaults to the test NATS URL from setup.
 */
export async function isNatsAvailable(url?: string): Promise<boolean> {
  try {
    const nats = await createNATSClient({
      servers: url || testConfig.natsUrl,
      name: 'e2e-health-check',
    });
    await nats.disconnect();
    return true;
  } catch {
    return false;
  }
}

// Re-export testConfig for tests to use
export { testConfig };

/**
 * Verify that a plan status update contains expected fields.
 */
export function verifyPlanStatus(status: CoordinatorStatusUpdate): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (!status.ticket) {
    errors.push('Missing ticket info');
  } else {
    if (!status.ticket.identifier) errors.push('Missing ticket identifier');
    if (!status.ticket.url) errors.push('Missing ticket URL');
  }

  if (!status.plan) {
    errors.push('Missing plan info');
  } else {
    if (!status.plan.summary) errors.push('Missing plan summary');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Extract request ID from CLI output.
 */
export function extractRequestId(output: string): string | null {
  const match = output.match(/Code Change ID:\s*([a-f0-9-]+)/i);
  return match ? match[1] : null;
}
