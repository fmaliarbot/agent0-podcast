/**
 * SchedulerService
 *
 * Loads schedule definitions from JSON files, registers cron jobs via node-schedule,
 * and publishes ScheduledTaskTrigger messages to NATS on each firing.
 *
 * Schedule files are watched for changes (add/edit/delete) and hot-reloaded
 * without requiring a daemon restart.
 */

import * as schedule from 'node-schedule';
import * as fs from 'fs';
import * as path from 'path';
import { NATSClient, Topics } from '../nats';
import type { ScheduledTaskDefinition, ScheduledTaskTrigger } from '../nats/types';

const DEFAULT_SCHEDULE_DIR = '/data/schedules';

export class SchedulerService {
  private jobs: Map<string, schedule.Job> = new Map();
  private scheduleDir: string;
  private nats: NATSClient;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimers: Map<string, NodeJS.Timeout> = new Map();

  constructor(nats: NATSClient, scheduleDir?: string) {
    this.nats = nats;
    this.scheduleDir = scheduleDir || process.env.SCHEDULE_DIR || DEFAULT_SCHEDULE_DIR;
  }

  async start(): Promise<void> {
    if (!fs.existsSync(this.scheduleDir)) {
      fs.mkdirSync(this.scheduleDir, { recursive: true });
      console.log(`[Scheduler] Created schedule directory: ${this.scheduleDir}`);
    }

    this.loadAllSchedules();

    this.watcher = fs.watch(this.scheduleDir, (eventType, filename) => {
      if (!filename?.endsWith('.json')) return;

      // Debounce rapid fs events (editors sometimes trigger multiple events per save)
      const existing = this.debounceTimers.get(filename);
      if (existing) clearTimeout(existing);

      this.debounceTimers.set(
        filename,
        setTimeout(() => {
          this.debounceTimers.delete(filename);
          console.log(`[Scheduler] Detected ${eventType} for ${filename}, reloading...`);
          this.reloadSchedule(filename);
        }, 500),
      );
    });

    console.log(`[Scheduler] Started with ${this.jobs.size} scheduled task(s)`);
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const job of this.jobs.values()) {
      job.cancel();
    }
    this.jobs.clear();
    console.log('[Scheduler] Stopped');
  }

  getJobCount(): number {
    return this.jobs.size;
  }

  getScheduleDir(): string {
    return this.scheduleDir;
  }

  listSchedules(): ScheduledTaskDefinition[] {
    const results: ScheduledTaskDefinition[] = [];
    try {
      const files = fs.readdirSync(this.scheduleDir).filter(f => f.endsWith('.json'));
      for (const file of files) {
        try {
          const raw = fs.readFileSync(path.join(this.scheduleDir, file), 'utf-8');
          results.push(JSON.parse(raw) as ScheduledTaskDefinition);
        } catch {
          // skip malformed files
        }
      }
    } catch {
      // directory may not exist yet
    }
    return results;
  }

  private loadAllSchedules(): void {
    let files: string[];
    try {
      files = fs.readdirSync(this.scheduleDir).filter(f => f.endsWith('.json'));
    } catch {
      console.warn(`[Scheduler] Could not read schedule directory: ${this.scheduleDir}`);
      return;
    }

    for (const file of files) {
      this.registerSchedule(file);
    }
  }

  private reloadSchedule(filename: string): void {
    const name = filename.replace('.json', '');
    const existing = this.jobs.get(name);
    if (existing) {
      existing.cancel();
      this.jobs.delete(name);
      console.log(`[Scheduler] Cancelled existing job: ${name}`);
    }

    const filePath = path.join(this.scheduleDir, filename);
    if (fs.existsSync(filePath)) {
      this.registerSchedule(filename);
    } else {
      console.log(`[Scheduler] Schedule file removed: ${name}`);
    }
  }

  private registerSchedule(filename: string): void {
    const filePath = path.join(this.scheduleDir, filename);
    let def: ScheduledTaskDefinition;

    try {
      def = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ScheduledTaskDefinition;
    } catch (err) {
      console.error(`[Scheduler] Failed to parse ${filename}:`, err instanceof Error ? err.message : err);
      return;
    }

    if (!def.name || !def.cron || !def.prompt || !def.channel) {
      console.error(`[Scheduler] Invalid schedule ${filename}: missing required fields (name, cron, prompt, channel)`);
      return;
    }

    if (!def.enabled) {
      console.log(`[Scheduler] Skipping disabled schedule: ${def.name}`);
      return;
    }

    try {
      const job = schedule.scheduleJob(
        def.name,
        { rule: def.cron, tz: def.timezone },
        () => this.onCronFire(def),
      );

      if (job) {
        this.jobs.set(def.name, job);
        const next = job.nextInvocation();
        console.log(`[Scheduler] Registered "${def.name}" (${def.cron}${def.timezone ? ` ${def.timezone}` : ''}) → next: ${next}`);
      } else {
        console.error(`[Scheduler] Failed to register "${def.name}" — invalid cron expression: ${def.cron}`);
      }
    } catch (err) {
      console.error(`[Scheduler] Error registering "${def.name}":`, err instanceof Error ? err.message : err);
    }
  }

  private async onCronFire(def: ScheduledTaskDefinition): Promise<void> {
    console.log(`[Scheduler] Firing scheduled task: ${def.name}`);

    const trigger: ScheduledTaskTrigger = {
      name: def.name,
      prompt: def.prompt,
      app: def.app,
      channel: def.channel,
      botId: def.botId || 'bot2',
      model: def.model,
      resultDisplay: def.resultDisplay,
      createdBy: def.createdBy,
      createdByName: def.createdByName,
      timestamp: new Date().toISOString(),
    };

    try {
      await this.nats.publish(Topics.scheduledTrigger(), trigger);
      console.log(`[Scheduler] Published trigger for "${def.name}" to ${Topics.scheduledTrigger()}`);
    } catch (err) {
      console.error(`[Scheduler] Failed to publish trigger for "${def.name}":`, err instanceof Error ? err.message : err);
    }
  }
}
