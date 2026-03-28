/**
 * E2E Test Setup
 *
 * Handles spawning isolated NATS server and daemon for E2E tests.
 * Uses a dedicated port (4223) to avoid interfering with production.
 */

import { spawn, ChildProcess } from 'child_process';
import { createNATSClient } from '../../nats/index.js';

// Test infrastructure configuration
// Allow override via env vars for testing against running daemon
const TEST_NATS_PORT = process.env.TEST_NATS_PORT ? parseInt(process.env.TEST_NATS_PORT, 10) : 4223;
const TEST_NATS_URL = process.env.TEST_NATS_URL || `nats://localhost:${TEST_NATS_PORT}`;

// Exported for tests to import directly
export const testConfig = {
  natsUrl: TEST_NATS_URL,
  natsPort: TEST_NATS_PORT,
  isReady: false,
};

/**
 * Check if NATS is available on the given URL
 */
async function isNatsAvailable(url: string): Promise<boolean> {
  try {
    const nats = await createNATSClient({
      servers: url,
      name: 'e2e-setup-check',
    });
    await nats.disconnect();
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for NATS to become available
 */
async function waitForNats(url: string, timeout = 10000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await isNatsAvailable(url)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`NATS did not become available at ${url} within ${timeout}ms`);
}

/**
 * Start NATS server on the test port using docker
 */
async function startNats(): Promise<ChildProcess | null> {
  // Check if NATS is already running on test port
  if (await isNatsAvailable(testConfig.natsUrl)) {
    console.log(`[E2E Setup] NATS already running on port ${testConfig.natsPort}`);
    return null;
  }

  console.log(`[E2E Setup] Starting NATS via docker on port ${testConfig.natsPort}...`);

  // Use docker to run NATS
  const proc = spawn('docker', [
    'run',
    '--rm',
    '--name', 'agent0-e2e-nats',
    '-p', `${testConfig.natsPort}:4222`,
    'nats:latest',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  proc.stdout?.on('data', (data) => {
    if (process.env.E2E_DEBUG) {
      console.log('[NATS]', data.toString().trim());
    }
  });

  proc.stderr?.on('data', (data) => {
    if (process.env.E2E_DEBUG) {
      console.error('[NATS ERR]', data.toString().trim());
    }
  });

  proc.on('error', (err) => {
    console.error('[E2E Setup] Failed to start NATS:', err.message);
    console.error('[E2E Setup] Make sure docker is running');
  });

  // Wait for NATS to be ready
  await waitForNats(testConfig.natsUrl);
  console.log(`[E2E Setup] NATS server ready on port ${testConfig.natsPort}`);

  return proc;
}

// Track spawned processes for cleanup
let natsProcess: ChildProcess | null = null;
let daemonProcess: ChildProcess | null = null;

/**
 * Start daemon process pointing to test NATS
 */
async function startDaemon(): Promise<ChildProcess> {
  console.log('[E2E Setup] Starting daemon...');

  // Use tsx via npm script for ESM compatibility
  const proc = spawn('npm', ['run', 'dev:daemon'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NATS_URL: testConfig.natsUrl,
      LINEAR_MOCK_MODE: 'true',
      MAX_WORKTREES: '100', // Higher limit for E2E tests (to accommodate existing worktrees)
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: true,
  });

  let output = '';
  let errorOutput = '';

  proc.stdout?.on('data', (data) => {
    output += data.toString();
    if (process.env.E2E_DEBUG) {
      console.log('[DAEMON]', data.toString().trim());
    }
  });

  proc.stderr?.on('data', (data) => {
    errorOutput += data.toString();
    if (process.env.E2E_DEBUG) {
      console.error('[DAEMON ERR]', data.toString().trim());
    }
  });

  // Wait for daemon to be ready
  const timeout = 30000;
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (output.includes('Daemon is ready')) {
      console.log('[E2E Setup] Daemon is ready');
      return proc;
    }
    // Check if process exited
    if (proc.exitCode !== null) {
      console.error('[E2E Setup] Daemon exited with code:', proc.exitCode);
      console.error('[E2E Setup] Daemon stdout:', output.slice(-500));
      console.error('[E2E Setup] Daemon stderr:', errorOutput.slice(-500));
      throw new Error(`Daemon exited unexpectedly with code ${proc.exitCode}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  console.error('[E2E Setup] Daemon stdout:', output.slice(-1000));
  console.error('[E2E Setup] Daemon stderr:', errorOutput.slice(-1000));
  proc.kill();
  throw new Error('Daemon did not become ready within 30s');
}

/**
 * Global setup - called once before all E2E tests
 */
export async function setup(): Promise<void> {
  console.log('\n[E2E Setup] Initializing isolated test environment...');
  console.log(`[E2E Setup] Using NATS URL: ${testConfig.natsUrl}`);

  try {
    // Start NATS (or use existing)
    natsProcess = await startNats();

    // Start daemon
    daemonProcess = await startDaemon();

    // Give daemon extra time to ensure all subscriptions are established
    console.log('[E2E Setup] Waiting for daemon subscriptions to stabilize...');
    await new Promise((r) => setTimeout(r, 2000));

    // Mark as ready
    testConfig.isReady = true;

    console.log('[E2E Setup] Test environment ready\n');
  } catch (error) {
    console.error('[E2E Setup] Failed to initialize:', error);
    await teardown();
    throw error;
  }
}

/**
 * Global teardown - called once after all E2E tests
 */
export async function teardown(): Promise<void> {
  console.log('\n[E2E Setup] Cleaning up test environment...');

  if (daemonProcess) {
    console.log('[E2E Setup] Stopping daemon...');
    daemonProcess.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1000));
    daemonProcess = null;
  }

  if (natsProcess) {
    console.log('[E2E Setup] Stopping NATS container...');
    // Kill the docker process
    natsProcess.kill('SIGTERM');
    // Also explicitly stop the container by name
    spawn('docker', ['stop', 'agent0-e2e-nats'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 1000));
    natsProcess = null;
  }

  testConfig.isReady = false;
  console.log('[E2E Setup] Cleanup complete\n');
}
