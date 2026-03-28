import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { SchedulerService } from '../daemon/scheduler';
import type { ScheduledTaskDefinition, ScheduledTaskTrigger } from '../nats/types';

const TEST_SCHEDULE_DIR = path.join(__dirname, 'fixtures', 'test-schedules');

function makeSchedule(overrides: Partial<ScheduledTaskDefinition> = {}): ScheduledTaskDefinition {
  return {
    name: 'test-task',
    cron: '0 9 * * 1-5',
    timezone: 'America/New_York',
    prompt: 'Check for errors in live-api',
    app: 'live-api',
    channel: 'C0123ABCDEF',
    botId: 'bot1',
    model: 'sonnet',
    createdBy: 'U12345',
    createdByName: 'testuser',
    createdAt: '2026-03-06T12:00:00Z',
    enabled: true,
    ...overrides,
  };
}

function writeSchedule(name: string, def: ScheduledTaskDefinition): void {
  fs.writeFileSync(
    path.join(TEST_SCHEDULE_DIR, `${name}.json`),
    JSON.stringify(def, null, 2),
  );
}

// Mock NATSClient — only needs publish()
function createMockNats() {
  return {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn().mockResolvedValue(undefined),
    request: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
  } as any;
}

describe('SchedulerService', () => {
  let mockNats: ReturnType<typeof createMockNats>;

  beforeEach(() => {
    fs.mkdirSync(TEST_SCHEDULE_DIR, { recursive: true });
    mockNats = createMockNats();
  });

  afterEach(async () => {
    fs.rmSync(TEST_SCHEDULE_DIR, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('start and load', () => {
    it('creates schedule directory if it does not exist', async () => {
      const nonexistent = path.join(TEST_SCHEDULE_DIR, 'subdir');
      const scheduler = new SchedulerService(mockNats, nonexistent);
      await scheduler.start();
      scheduler.stop();

      expect(fs.existsSync(nonexistent)).toBe(true);
    });

    it('loads schedule files on startup', async () => {
      writeSchedule('daily-patrol', makeSchedule({ name: 'daily-patrol' }));
      writeSchedule('weekly-report', makeSchedule({ name: 'weekly-report', cron: '0 10 * * 1' }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();

      expect(scheduler.getJobCount()).toBe(2);
      scheduler.stop();
    });

    it('skips disabled schedules', async () => {
      writeSchedule('enabled-task', makeSchedule({ name: 'enabled-task' }));
      writeSchedule('disabled-task', makeSchedule({ name: 'disabled-task', enabled: false }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();

      expect(scheduler.getJobCount()).toBe(1);
      scheduler.stop();
    });

    it('skips malformed JSON files', async () => {
      writeSchedule('good-task', makeSchedule({ name: 'good-task' }));
      fs.writeFileSync(path.join(TEST_SCHEDULE_DIR, 'bad.json'), 'not valid json');

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();

      expect(scheduler.getJobCount()).toBe(1);
      scheduler.stop();
    });

    it('skips schedules missing required fields', async () => {
      const incomplete = { name: 'incomplete', cron: '0 9 * * *', enabled: true } as any;
      writeSchedule('incomplete', incomplete);

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();

      expect(scheduler.getJobCount()).toBe(0);
      scheduler.stop();
    });

    it('skips schedules with invalid cron expressions', async () => {
      writeSchedule('bad-cron', makeSchedule({ name: 'bad-cron', cron: 'not a cron' }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();

      expect(scheduler.getJobCount()).toBe(0);
      scheduler.stop();
    });

    it('ignores non-JSON files', async () => {
      writeSchedule('real-task', makeSchedule({ name: 'real-task' }));
      fs.writeFileSync(path.join(TEST_SCHEDULE_DIR, 'README.md'), '# Schedules');

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();

      expect(scheduler.getJobCount()).toBe(1);
      scheduler.stop();
    });
  });

  describe('listSchedules', () => {
    it('returns all schedule definitions', async () => {
      writeSchedule('task-a', makeSchedule({ name: 'task-a' }));
      writeSchedule('task-b', makeSchedule({ name: 'task-b', enabled: false }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      const schedules = scheduler.listSchedules();

      expect(schedules).toHaveLength(2);
      expect(schedules.map(s => s.name).sort()).toEqual(['task-a', 'task-b']);
    });

    it('returns empty array when no schedules exist', () => {
      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      expect(scheduler.listSchedules()).toEqual([]);
    });
  });

  describe('cron firing', () => {
    it('publishes ScheduledTaskTrigger to NATS on cron fire', async () => {
      // Use a cron that fires every second for testing
      writeSchedule('fast-task', makeSchedule({
        name: 'fast-task',
        cron: '* * * * * *', // every second (node-schedule supports 6 fields)
      }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();

      // Wait for the cron to fire (slightly over 1 second)
      await new Promise(resolve => setTimeout(resolve, 1500));

      expect(mockNats.publish).toHaveBeenCalled();
      const [topic, payload] = mockNats.publish.mock.calls[0];
      expect(topic).toBe('agent0.scheduled.trigger');
      expect(payload).toMatchObject({
        name: 'fast-task',
        prompt: 'Check for errors in live-api',
        app: 'live-api',
        channel: 'C0123ABCDEF',
        botId: 'bot1',
        createdBy: 'U12345',
        createdByName: 'testuser',
      });
      expect(payload.timestamp).toBeDefined();

      scheduler.stop();
    }, 5000);

    it('passes resultDisplay through to trigger payload', async () => {
      writeSchedule('thread-task', makeSchedule({
        name: 'thread-task',
        cron: '* * * * * *',
        resultDisplay: 'thread',
      }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();

      await new Promise(resolve => setTimeout(resolve, 1500));

      expect(mockNats.publish).toHaveBeenCalled();
      const [, payload] = mockNats.publish.mock.calls[0];
      expect(payload.resultDisplay).toBe('thread');

      scheduler.stop();
    }, 5000);
  });

  describe('stop', () => {
    it('cancels all jobs on stop', async () => {
      writeSchedule('task-1', makeSchedule({ name: 'task-1' }));
      writeSchedule('task-2', makeSchedule({ name: 'task-2', cron: '0 10 * * 1' }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();
      expect(scheduler.getJobCount()).toBe(2);

      scheduler.stop();
      expect(scheduler.getJobCount()).toBe(0);
    });
  });

  describe('hot-reload via file watch', () => {
    it('registers a new schedule when a file is added', async () => {
      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();
      expect(scheduler.getJobCount()).toBe(0);

      // Add a schedule file
      writeSchedule('new-task', makeSchedule({ name: 'new-task' }));

      // Wait for fs.watch debounce (500ms) + buffer
      await new Promise(resolve => setTimeout(resolve, 1000));

      expect(scheduler.getJobCount()).toBe(1);
      scheduler.stop();
    }, 5000);

    it('removes a job when a schedule file is deleted', async () => {
      writeSchedule('will-delete', makeSchedule({ name: 'will-delete' }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();
      expect(scheduler.getJobCount()).toBe(1);

      // Delete the file
      fs.unlinkSync(path.join(TEST_SCHEDULE_DIR, 'will-delete.json'));

      // Wait for fs.watch debounce + buffer
      await new Promise(resolve => setTimeout(resolve, 1000));

      expect(scheduler.getJobCount()).toBe(0);
      scheduler.stop();
    }, 5000);

    it('updates a job when a schedule file is modified', async () => {
      writeSchedule('mutable-task', makeSchedule({ name: 'mutable-task' }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();
      expect(scheduler.getJobCount()).toBe(1);

      // Disable the schedule
      writeSchedule('mutable-task', makeSchedule({ name: 'mutable-task', enabled: false }));

      // Wait for fs.watch debounce + buffer
      await new Promise(resolve => setTimeout(resolve, 1000));

      expect(scheduler.getJobCount()).toBe(0);
      scheduler.stop();
    }, 5000);
  });

  describe('NATS publish failure', () => {
    it('logs error but does not crash when NATS publish fails', async () => {
      mockNats.publish.mockRejectedValue(new Error('NATS connection lost'));

      writeSchedule('failing-task', makeSchedule({
        name: 'failing-task',
        cron: '* * * * * *',
      }));

      const scheduler = new SchedulerService(mockNats, TEST_SCHEDULE_DIR);
      await scheduler.start();

      // Wait for cron to fire
      await new Promise(resolve => setTimeout(resolve, 1500));

      // Should have attempted to publish
      expect(mockNats.publish).toHaveBeenCalled();

      // Scheduler should still be running (not crashed)
      expect(scheduler.getJobCount()).toBe(1);
      scheduler.stop();
    }, 5000);
  });
});
