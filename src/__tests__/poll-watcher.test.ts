import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { PollWatcher, calculateIntervalFromDuration } from '../daemon/poll-watcher';
import type { PollDefinition } from '../nats/types';

const TEST_POLL_DIR = path.join(__dirname, 'fixtures', 'test-polls');

function makePoll(overrides: Partial<PollDefinition> = {}): PollDefinition {
  return {
    name: 'test-poll',
    sessionId: 'abc12345',
    checkCommand: 'echo "running"',
    completionValues: ['completed'],
    intervalSeconds: 30,
    maxAttempts: 120,
    heartbeatEvery: 10,
    errorThreshold: 5,
    promptTemplate: 'Job finished. Result: {{result}}',
    slackChannel: 'C0123ABCDEF',
    slackThreadTs: '1234567890.123456',
    botId: 'bot1',
    app: 'live-api',
    createdAt: '2026-03-14T12:00:00Z',
    attempts: 0,
    consecutiveErrors: 0,
    ...overrides,
  };
}

function writePoll(name: string, def: PollDefinition): void {
  fs.writeFileSync(
    path.join(TEST_POLL_DIR, `${name}.json`),
    JSON.stringify(def, null, 2),
  );
}

function createMockNats() {
  return {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn().mockResolvedValue(undefined),
    request: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
  } as any;
}

describe('calculateIntervalFromDuration', () => {
  it('returns 10s interval for jobs <= 2 minutes', () => {
    expect(calculateIntervalFromDuration(60)).toEqual({ interval: 10, maxAttempts: 12 });
    expect(calculateIntervalFromDuration(120)).toEqual({ interval: 10, maxAttempts: 24 });
  });

  it('returns 20s interval for jobs <= 10 minutes', () => {
    expect(calculateIntervalFromDuration(300)).toEqual({ interval: 20, maxAttempts: 30 });
    expect(calculateIntervalFromDuration(600)).toEqual({ interval: 20, maxAttempts: 60 });
  });

  it('returns 45s interval for jobs <= 30 minutes', () => {
    expect(calculateIntervalFromDuration(900)).toEqual({ interval: 45, maxAttempts: 40 });
    expect(calculateIntervalFromDuration(1800)).toEqual({ interval: 45, maxAttempts: 80 });
  });

  it('returns 90s interval for jobs <= 2 hours', () => {
    expect(calculateIntervalFromDuration(3600)).toEqual({ interval: 90, maxAttempts: 80 });
    expect(calculateIntervalFromDuration(7200)).toEqual({ interval: 90, maxAttempts: 160 });
  });

  it('returns 180s interval for jobs > 2 hours', () => {
    expect(calculateIntervalFromDuration(14400)).toEqual({ interval: 180, maxAttempts: 160 });
  });

  it('caps maxAttempts at 720', () => {
    const result = calculateIntervalFromDuration(100000);
    expect(result.maxAttempts).toBe(720);
  });
});

describe('PollWatcher', () => {
  let mockNats: ReturnType<typeof createMockNats>;

  beforeEach(() => {
    fs.mkdirSync(TEST_POLL_DIR, { recursive: true });
    mockNats = createMockNats();
  });

  afterEach(async () => {
    fs.rmSync(TEST_POLL_DIR, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('start and load', () => {
    it('creates poll directory if it does not exist', async () => {
      const nonexistent = path.join(TEST_POLL_DIR, 'subdir');
      const watcher = new PollWatcher(mockNats, nonexistent);
      await watcher.start();
      watcher.stop();

      expect(fs.existsSync(nonexistent)).toBe(true);
    });

    it('loads poll files on startup', async () => {
      writePoll('poll-a', makePoll({ name: 'poll-a', sessionId: 'sess-a' }));
      writePoll('poll-b', makePoll({ name: 'poll-b', sessionId: 'sess-b' }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      expect(watcher.getPollCount()).toBe(2);
      watcher.stop();
    });

    it('skips malformed JSON files', async () => {
      writePoll('good-poll', makePoll({ name: 'good-poll' }));
      fs.writeFileSync(path.join(TEST_POLL_DIR, 'bad.json'), 'not valid json');

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      expect(watcher.getPollCount()).toBe(1);
      watcher.stop();
    });

    it('skips polls missing required fields', async () => {
      const incomplete = { name: 'incomplete', sessionId: 'x' } as any;
      writePoll('incomplete', incomplete);

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      expect(watcher.getPollCount()).toBe(0);
      watcher.stop();
    });

    it('ignores non-JSON files', async () => {
      writePoll('real-poll', makePoll({ name: 'real-poll' }));
      fs.writeFileSync(path.join(TEST_POLL_DIR, 'README.md'), '# Polls');

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      expect(watcher.getPollCount()).toBe(1);
      watcher.stop();
    });

    it('rejects duplicate sessionId', async () => {
      writePoll('poll-1', makePoll({ name: 'poll-1', sessionId: 'same-session' }));
      writePoll('poll-2', makePoll({ name: 'poll-2', sessionId: 'same-session' }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      expect(watcher.getPollCount()).toBe(1);
      watcher.stop();
    });

    it('enforces minimum interval', async () => {
      writePoll('fast-poll', makePoll({ name: 'fast-poll', intervalSeconds: 1 }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      const polls = watcher.listPolls();
      expect(polls[0].intervalSeconds).toBe(10);
      watcher.stop();
    });

    it('enforces maximum attempts cap', async () => {
      writePoll('long-poll', makePoll({ name: 'long-poll', maxAttempts: 9999 }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      const polls = watcher.listPolls();
      expect(polls[0].maxAttempts).toBe(720);
      watcher.stop();
    });

    it('publishes started event on registration', async () => {
      writePoll('start-poll', makePoll({ name: 'start-poll' }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      const statusCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic === 'agent0.poll.status'
      );
      expect(statusCalls.length).toBeGreaterThanOrEqual(1);
      expect(statusCalls[0][1].type).toBe('started');
      expect(statusCalls[0][1].pollName).toBe('start-poll');

      watcher.stop();
    });
  });

  describe('adaptive interval from expectedDuration', () => {
    it('calculates interval from expectedDurationSeconds', async () => {
      writePoll('adaptive-poll', makePoll({
        name: 'adaptive-poll',
        expectedDurationSeconds: 600,
        intervalSeconds: undefined,
        maxAttempts: undefined,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      const polls = watcher.listPolls();
      expect(polls[0].intervalSeconds).toBe(20);
      expect(polls[0].maxAttempts).toBe(60);
      watcher.stop();
    });

    it('uses explicit interval over calculated when both provided', async () => {
      writePoll('explicit-poll', makePoll({
        name: 'explicit-poll',
        expectedDurationSeconds: 600,
        intervalSeconds: 45,
        maxAttempts: undefined,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      const polls = watcher.listPolls();
      expect(polls[0].intervalSeconds).toBe(45);
      watcher.stop();
    });
  });

  describe('completionValues optional', () => {
    it('registers polls without completionValues', async () => {
      writePoll('no-complete', makePoll({
        name: 'no-complete',
        completionValues: undefined,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      expect(watcher.getPollCount()).toBe(1);
      watcher.stop();
    });
  });

  describe('listPolls', () => {
    it('returns all active poll definitions', async () => {
      writePoll('poll-x', makePoll({ name: 'poll-x', sessionId: 'x' }));
      writePoll('poll-y', makePoll({ name: 'poll-y', sessionId: 'y' }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      const polls = watcher.listPolls();
      expect(polls).toHaveLength(2);
      expect(polls.map(p => p.name).sort()).toEqual(['poll-x', 'poll-y']);
      watcher.stop();
    });
  });

  describe('completion detection (fast-path)', () => {
    it('detects completion via completionValues and publishes followup', async () => {
      writePoll('done-poll', makePoll({
        name: 'done-poll',
        sessionId: 'sess-done',
        checkCommand: 'echo "completed"',
        completionValues: ['completed'],
        intervalSeconds: 10,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      // Mock interpretWithSonnet to avoid CLI dependency
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue(null);
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 13_000));

      const followupCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic.includes('.followup')
      );
      expect(followupCalls.length).toBeGreaterThanOrEqual(1);

      const [topic, payload] = followupCalls[0];
      expect(topic).toBe('agent0.investigation.sess-done.followup');
      expect(payload.id).toBe('sess-done');
      expect(payload.prompt).toContain('completed');

      // Should have published completed poll status
      const statusCalls = mockNats.publish.mock.calls.filter(
        ([topic, payload]: [string, any]) => topic === 'agent0.poll.status' && payload.type === 'completed'
      );
      expect(statusCalls.length).toBeGreaterThanOrEqual(1);

      expect(fs.existsSync(path.join(TEST_POLL_DIR, 'done-poll.json'))).toBe(false);
      expect(watcher.getPollCount()).toBe(0);

      watcher.stop();
    }, 20_000);

    it('runs resultCommand on completion and interpolates into promptTemplate', async () => {
      writePoll('result-poll', makePoll({
        name: 'result-poll',
        sessionId: 'sess-result',
        checkCommand: 'echo "completed"',
        completionValues: ['completed'],
        resultCommand: 'echo "success: all tests passed"',
        promptTemplate: 'Deploy finished. {{result}}',
        intervalSeconds: 10,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue(null);
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 11_000));

      const followupCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic.includes('.followup')
      );
      expect(followupCalls.length).toBeGreaterThanOrEqual(1);

      const [, payload] = followupCalls[0];
      expect(payload.prompt).toBe('Deploy finished. success: all tests passed');

      watcher.stop();
    }, 15_000);
  });

  describe('Sonnet interpretation', () => {
    it('completes via Sonnet when no completionValues set', async () => {
      writePoll('sonnet-poll', makePoll({
        name: 'sonnet-poll',
        sessionId: 'sess-sonnet',
        checkCommand: 'echo "all tests passed, build succeeded"',
        completionValues: undefined,
        intervalSeconds: 10,
        heartbeatEvery: 1,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue({
        status: 'completed',
        progress: 'Build succeeded, all tests passed',
        isComplete: true,
      });
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 13_000));

      const followupCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic.includes('.followup')
      );
      expect(followupCalls.length).toBeGreaterThanOrEqual(1);

      watcher.stop();
    }, 20_000);

    it('publishes progress update when Sonnet reports running', async () => {
      writePoll('progress-poll', makePoll({
        name: 'progress-poll',
        sessionId: 'sess-progress',
        checkCommand: 'echo "running step 2 of 5"',
        completionValues: undefined,
        intervalSeconds: 10,
        heartbeatEvery: 1,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue({
        status: 'running',
        progress: 'Step 2 of 5: running integration tests',
        isComplete: false,
      });
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 11_000));

      const updateCalls = mockNats.publish.mock.calls.filter(
        ([topic, payload]: [string, any]) => topic === 'agent0.poll.status' && payload.type === 'update'
      );
      expect(updateCalls.length).toBeGreaterThanOrEqual(1);
      expect(updateCalls[0][1].progress).toContain('Step 2 of 5');

      // Should NOT have published a followup (still running)
      const followupCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic.includes('.followup')
      );
      expect(followupCalls.length).toBe(0);

      watcher.stop();
    }, 15_000);

    it('handles failed status from Sonnet', async () => {
      writePoll('fail-poll', makePoll({
        name: 'fail-poll',
        sessionId: 'sess-fail',
        checkCommand: 'echo "error: build failed"',
        completionValues: undefined,
        intervalSeconds: 10,
        heartbeatEvery: 1,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue({
        status: 'failed',
        progress: 'Build failed with compilation errors',
        isComplete: true,
      });
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 11_000));

      const failedCalls = mockNats.publish.mock.calls.filter(
        ([topic, payload]: [string, any]) => topic === 'agent0.poll.status' && payload.type === 'failed'
      );
      expect(failedCalls.length).toBeGreaterThanOrEqual(1);

      // Should have published a followup with TIMEOUT prefix (failed path)
      const followupCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic.includes('.followup')
      );
      expect(followupCalls.length).toBeGreaterThanOrEqual(1);

      watcher.stop();
    }, 15_000);

    it('sends basic heartbeat when Sonnet interpretation fails', async () => {
      writePoll('sonnet-fail-poll', makePoll({
        name: 'sonnet-fail-poll',
        sessionId: 'sess-sfail',
        checkCommand: 'echo "some output"',
        completionValues: undefined,
        intervalSeconds: 10,
        heartbeatEvery: 1,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue(null);
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 11_000));

      const updateCalls = mockNats.publish.mock.calls.filter(
        ([topic, payload]: [string, any]) => topic === 'agent0.poll.status' && payload.type === 'update'
      );
      expect(updateCalls.length).toBeGreaterThanOrEqual(1);
      expect(updateCalls[0][1].status).toContain('Still watching');

      watcher.stop();
    }, 15_000);
  });

  describe('poll status events', () => {
    it('publishes to agent0.poll.status topic', async () => {
      writePoll('status-topic', makePoll({
        name: 'status-topic',
        sessionId: 'sess-topic',
        checkCommand: 'echo "completed"',
        completionValues: ['completed'],
        intervalSeconds: 10,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue(null);
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 11_000));

      const allPollStatusCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic === 'agent0.poll.status'
      );
      expect(allPollStatusCalls.length).toBeGreaterThanOrEqual(2); // started + completed

      const types = allPollStatusCalls.map(([, p]: [string, any]) => p.type);
      expect(types).toContain('started');
      expect(types).toContain('completed');

      // Verify event structure
      const startedEvent = allPollStatusCalls.find(([, p]: [string, any]) => p.type === 'started')![1];
      expect(startedEvent.pollName).toBe('status-topic');
      expect(startedEvent.sessionId).toBe('sess-topic');
      expect(startedEvent.slackChannel).toBe('C0123ABCDEF');
      expect(typeof startedEvent.elapsedSeconds).toBe('number');

      watcher.stop();
    }, 15_000);

    it('includes expectedDurationSeconds in events when set', async () => {
      writePoll('est-poll', makePoll({
        name: 'est-poll',
        expectedDurationSeconds: 300,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      const startedCalls = mockNats.publish.mock.calls.filter(
        ([topic, payload]: [string, any]) => topic === 'agent0.poll.status' && payload.type === 'started'
      );
      expect(startedCalls.length).toBe(1);
      expect(startedCalls[0][1].expectedDurationSeconds).toBe(300);

      watcher.stop();
    });
  });

  describe('state persistence', () => {
    it('persists attempt count across ticks', async () => {
      writePoll('persist-poll', makePoll({
        name: 'persist-poll',
        sessionId: 'sess-persist',
        checkCommand: 'echo "running"',
        completionValues: ['completed'],
        intervalSeconds: 10,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue(null);
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 11_000));

      const data = JSON.parse(fs.readFileSync(path.join(TEST_POLL_DIR, 'persist-poll.json'), 'utf-8'));
      expect(data.attempts).toBeGreaterThanOrEqual(1);
      expect(data.lastStatus).toBe('running');

      watcher.stop();
    }, 15_000);
  });

  describe('error handling', () => {
    it('aborts after consecutive error threshold', async () => {
      writePoll('error-poll', makePoll({
        name: 'error-poll',
        sessionId: 'sess-err',
        checkCommand: 'exit 1',
        completionValues: ['completed'],
        intervalSeconds: 10,
        errorThreshold: 1,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue(null);
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 13_000));

      const followupCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic.includes('.followup')
      );
      expect(followupCalls.length).toBeGreaterThanOrEqual(1);

      const [, payload] = followupCalls[0];
      expect(payload.prompt).toContain('TIMEOUT');

      const failedCalls = mockNats.publish.mock.calls.filter(
        ([topic, payload]: [string, any]) => topic === 'agent0.poll.status' && payload.type === 'failed'
      );
      expect(failedCalls.length).toBeGreaterThanOrEqual(1);

      watcher.stop();
    }, 20_000);
  });

  describe('timeout', () => {
    it('publishes timeout followup when max attempts exceeded', async () => {
      writePoll('timeout-poll', makePoll({
        name: 'timeout-poll',
        sessionId: 'sess-timeout',
        checkCommand: 'echo "running"',
        completionValues: ['completed'],
        intervalSeconds: 10,
        maxAttempts: 1,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue(null);
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 11_000));

      const followupCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic.includes('.followup')
      );
      expect(followupCalls.length).toBeGreaterThanOrEqual(1);

      const [, payload] = followupCalls[0];
      expect(payload.prompt).toContain('TIMEOUT');
      expect(payload.prompt).toContain('Timed out');

      const timeoutCalls = mockNats.publish.mock.calls.filter(
        ([topic, payload]: [string, any]) => topic === 'agent0.poll.status' && payload.type === 'timeout'
      );
      expect(timeoutCalls.length).toBeGreaterThanOrEqual(1);

      watcher.stop();
    }, 15_000);
  });

  describe('crash recovery', () => {
    it('re-processes polls with lastStatus matching completionValues on startup', async () => {
      writePoll('crash-poll', makePoll({
        name: 'crash-poll',
        sessionId: 'sess-crash',
        checkCommand: 'echo "completed"',
        completionValues: ['completed'],
        lastStatus: 'completed',
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 500));

      const followupCalls = mockNats.publish.mock.calls.filter(
        ([topic]: [string]) => topic.includes('.followup')
      );
      expect(followupCalls.length).toBeGreaterThanOrEqual(1);

      expect(watcher.getPollCount()).toBe(0);

      watcher.stop();
    });
  });

  describe('NATS publish failure', () => {
    it('leaves poll file intact when NATS publish fails on completion', async () => {
      mockNats.publish.mockRejectedValue(new Error('NATS connection lost'));

      writePoll('nats-fail', makePoll({
        name: 'nats-fail',
        sessionId: 'sess-nats',
        checkCommand: 'echo "completed"',
        completionValues: ['completed'],
        intervalSeconds: 10,
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue(null);
      await watcher.start();

      await new Promise(resolve => setTimeout(resolve, 11_000));

      expect(fs.existsSync(path.join(TEST_POLL_DIR, 'nats-fail.json'))).toBe(true);

      watcher.stop();
    }, 15_000);
  });

  describe('cancellation via file deletion', () => {
    it('clears in-memory interval when poll file is deleted', async () => {
      writePoll('cancel-poll', makePoll({
        name: 'cancel-poll',
        sessionId: 'sess-cancel',
        checkCommand: 'echo "running"',
        completionValues: ['completed'],
      }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();
      expect(watcher.getPollCount()).toBe(1);

      fs.unlinkSync(path.join(TEST_POLL_DIR, 'cancel-poll.json'));

      await new Promise(resolve => setTimeout(resolve, 1000));

      expect(watcher.getPollCount()).toBe(0);
      watcher.stop();
    }, 5000);
  });

  describe('hot-reload via file watch', () => {
    it('registers a new poll when a file is added', async () => {
      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();
      expect(watcher.getPollCount()).toBe(0);

      writePoll('new-poll', makePoll({ name: 'new-poll' }));

      await new Promise(resolve => setTimeout(resolve, 1000));

      expect(watcher.getPollCount()).toBe(1);
      watcher.stop();
    }, 5000);
  });

  describe('stop', () => {
    it('clears all polls on stop', async () => {
      writePoll('poll-1', makePoll({ name: 'poll-1', sessionId: 's1' }));
      writePoll('poll-2', makePoll({ name: 'poll-2', sessionId: 's2' }));

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      await watcher.start();
      expect(watcher.getPollCount()).toBe(2);

      watcher.stop();
      expect(watcher.getPollCount()).toBe(0);
    });
  });

  describe('concurrent poll limit', () => {
    it('rejects polls beyond the concurrent limit', async () => {
      for (let i = 0; i < 20; i++) {
        writePoll(`poll-${i}`, makePoll({ name: `poll-${i}`, sessionId: `sess-${i}` }));
      }

      const watcher = new PollWatcher(mockNats, TEST_POLL_DIR);
      vi.spyOn(watcher, 'interpretWithSonnet').mockResolvedValue(null);
      await watcher.start();
      expect(watcher.getPollCount()).toBe(20);

      writePoll('poll-overflow', makePoll({ name: 'poll-overflow', sessionId: 'sess-overflow' }));
      await new Promise(resolve => setTimeout(resolve, 1000));

      expect(watcher.getPollCount()).toBe(20);

      watcher.stop();
    }, 5000);
  });
});
