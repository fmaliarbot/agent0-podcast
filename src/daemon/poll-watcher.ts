/**
 * PollWatcher Service (V2)
 *
 * Watches for async job completion by polling external commands on an interval.
 * Uses Sonnet CLI for intelligent interpretation of raw check output.
 *
 * Three-tier architecture:
 *   Tier 1 — Bash poll (free): run check command, capture stdout, detect changes
 *   Tier 2 — Sonnet interpretation (cheap): on output change or heartbeat, interpret status
 *   Tier 3 — Full model resume (once): on completion, resume the Claude session
 *
 * Publishes PollStatusEvent to agent0.poll.status for Slack message lifecycle.
 * On completion/timeout: publishes InvestigationFollowup to resume the Claude session.
 */

import * as fs from 'fs';
import * as path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);
import { NATSClient, Topics } from '../nats';
import type { PollDefinition, PollStatusEvent, InvestigationFollowup } from '../nats/types';
import { runClaudeCLI } from './claude-cli';

const DEFAULT_POLL_DIR = '/data/polls';

const MIN_INTERVAL_SECONDS = 10;
const MAX_ATTEMPTS_LIMIT = 720;
const MAX_CONCURRENT_POLLS = 20;
const CHECK_COMMAND_TIMEOUT_MS = 30_000;
const CHECK_COMMAND_MAX_BUFFER = 1024 * 100; // 100KB
const SONNET_TIMEOUT_MS = 60_000;
const DEFAULT_HEARTBEAT_EVERY = 5;
const DEFAULT_ERROR_THRESHOLD = 5;

interface SonnetInterpretation {
  status: 'running' | 'completed' | 'failed' | 'unknown';
  progress: string;
  isComplete: boolean;
}

/**
 * Calculate polling interval and max attempts from expected job duration.
 */
export function calculateIntervalFromDuration(expectedSeconds: number): { interval: number; maxAttempts: number } {
  let interval: number;
  if (expectedSeconds <= 120) {
    interval = 10;
  } else if (expectedSeconds <= 600) {
    interval = 20;
  } else if (expectedSeconds <= 1800) {
    interval = 45;
  } else if (expectedSeconds <= 7200) {
    interval = 90;
  } else {
    interval = 180;
  }
  const maxAttempts = Math.min(Math.ceil((expectedSeconds * 2) / interval), MAX_ATTEMPTS_LIMIT);
  return { interval, maxAttempts };
}

export class PollWatcher {
  private polls: Map<string, { def: PollDefinition; interval: NodeJS.Timeout }> = new Map();
  private pollDir: string;
  private nats: NATSClient;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimers: Map<string, NodeJS.Timeout> = new Map();
  private selfWrittenFiles: Set<string> = new Set(); // Files written by persistPollState — ignore in fs.watch

  constructor(nats: NATSClient, pollDir?: string) {
    this.nats = nats;
    this.pollDir = pollDir || process.env.POLL_DIR || DEFAULT_POLL_DIR;
  }

  async start(): Promise<void> {
    if (!fs.existsSync(this.pollDir)) {
      fs.mkdirSync(this.pollDir, { recursive: true });
      console.log(`[PollWatcher] Created poll directory: ${this.pollDir}`);
    }

    this.loadAllPolls();

    this.watcher = fs.watch(this.pollDir, (eventType, filename) => {
      if (!filename?.endsWith('.json')) return;

      // Skip changes from our own persistPollState writes
      if (this.selfWrittenFiles.has(filename)) {
        this.selfWrittenFiles.delete(filename);
        return;
      }

      const existing = this.debounceTimers.get(filename);
      if (existing) clearTimeout(existing);

      this.debounceTimers.set(
        filename,
        setTimeout(() => {
          this.debounceTimers.delete(filename);
          console.log(`[PollWatcher] Detected ${eventType} for ${filename}, reloading...`);
          this.reloadPoll(filename);
        }, 500),
      );
    });

    console.log(`[PollWatcher] Started with ${this.polls.size} active poll(s)`);
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const entry of this.polls.values()) {
      clearInterval(entry.interval);
    }
    this.polls.clear();
    console.log('[PollWatcher] Stopped');
  }

  getPollCount(): number {
    return this.polls.size;
  }

  getPollDir(): string {
    return this.pollDir;
  }

  listPolls(): PollDefinition[] {
    return Array.from(this.polls.values()).map(e => e.def);
  }

  private loadAllPolls(): void {
    let files: string[];
    try {
      files = fs.readdirSync(this.pollDir).filter(f => f.endsWith('.json'));
    } catch {
      console.warn(`[PollWatcher] Could not read poll directory: ${this.pollDir}`);
      return;
    }

    for (const file of files) {
      this.registerPoll(file);
    }
  }

  private reloadPoll(filename: string): void {
    const name = filename.replace('.json', '');
    const existing = this.polls.get(name);
    if (existing) {
      clearInterval(existing.interval);
      this.polls.delete(name);
      console.log(`[PollWatcher] Cancelled existing poll: ${name}`);
    }

    const filePath = path.join(this.pollDir, filename);
    if (fs.existsSync(filePath)) {
      this.registerPoll(filename);
    } else {
      // File deleted — publish cancelled event
      console.log(`[PollWatcher] Poll file removed: ${name}`);
    }
  }

  private registerPoll(filename: string): void {
    const filePath = path.join(this.pollDir, filename);
    let def: PollDefinition;

    try {
      def = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as PollDefinition;
    } catch (err) {
      console.error(`[PollWatcher] Failed to parse ${filename}:`, err instanceof Error ? err.message : err);
      return;
    }

    if (!def.name || !def.sessionId || !def.checkCommand || !def.promptTemplate) {
      console.error(`[PollWatcher] Invalid poll ${filename}: missing required fields`);
      return;
    }

    // Calculate adaptive interval from expectedDuration if provided
    if (def.expectedDurationSeconds && !def.intervalSeconds) {
      const calculated = calculateIntervalFromDuration(def.expectedDurationSeconds);
      def.intervalSeconds = calculated.interval;
      if (!def.maxAttempts) {
        def.maxAttempts = calculated.maxAttempts;
      }
    }

    // Apply defaults and guardrails
    def.intervalSeconds = Math.max(def.intervalSeconds || 30, MIN_INTERVAL_SECONDS);
    def.maxAttempts = Math.min(def.maxAttempts || 120, MAX_ATTEMPTS_LIMIT);
    def.heartbeatEvery = def.heartbeatEvery ?? DEFAULT_HEARTBEAT_EVERY;
    def.errorThreshold = def.errorThreshold ?? DEFAULT_ERROR_THRESHOLD;
    def.attempts = def.attempts || 0;
    def.consecutiveErrors = def.consecutiveErrors || 0;

    if (this.polls.size >= MAX_CONCURRENT_POLLS) {
      console.error(`[PollWatcher] Concurrent poll limit (${MAX_CONCURRENT_POLLS}) reached, rejecting: ${def.name}`);
      return;
    }

    for (const existing of this.polls.values()) {
      if (existing.def.sessionId === def.sessionId && existing.def.name !== def.name) {
        console.error(`[PollWatcher] A poll already exists for session ${def.sessionId}, rejecting: ${def.name}`);
        return;
      }
    }

    // Crash recovery: if we have a completed status persisted, re-process
    if (def.completionValues && def.lastStatus && def.completionValues.includes(def.lastStatus.trim())) {
      console.log(`[PollWatcher] Crash recovery: ${def.name} has completed status "${def.lastStatus}", re-processing`);
      this.handleCompletion(def, def.lastStatus);
      return;
    }

    const interval = setInterval(() => this.tick(def.name), def.intervalSeconds * 1000);
    this.polls.set(def.name, { def, interval });

    // Publish started event
    this.publishPollStatus(def, 'started', 'Watching job...');

    console.log(`[PollWatcher] Registered "${def.name}" (session: ${def.sessionId}, every ${def.intervalSeconds}s, max ${def.maxAttempts} attempts${def.expectedDurationSeconds ? `, est. ${Math.round(def.expectedDurationSeconds / 60)}min` : ''})`);
  }

  private async tick(pollName: string): Promise<void> {
    const entry = this.polls.get(pollName);
    if (!entry) return;

    const def = entry.def;
    def.attempts = (def.attempts || 0) + 1;

    let stdout: string;
    try {
      const result = await execAsync(def.checkCommand, {
        timeout: CHECK_COMMAND_TIMEOUT_MS,
        maxBuffer: CHECK_COMMAND_MAX_BUFFER,
        encoding: 'utf-8',
        shell: '/bin/bash',
        env: { ...process.env },
      });
      stdout = result.stdout.trim();

      def.consecutiveErrors = 0;
    } catch (err) {
      def.consecutiveErrors = (def.consecutiveErrors || 0) + 1;
      const stderr = err instanceof Error ? err.message : String(err);
      console.error(`[PollWatcher] Check failed for "${def.name}" (${def.consecutiveErrors}/${def.errorThreshold}): ${stderr}`);

      if (def.consecutiveErrors >= (def.errorThreshold || DEFAULT_ERROR_THRESHOLD)) {
        console.error(`[PollWatcher] Error threshold reached for "${def.name}", aborting`);
        await this.publishPollStatus(def, 'failed', `Check command failing: ${stderr.substring(0, 200)}`);
        await this.handleTimeout(def, `Check command failed ${def.consecutiveErrors} times consecutively. Last error: ${stderr}`);
        return;
      }

      this.persistPollState(def);
      return;
    }

    const isFirstOutput = def.lastStatus === undefined;
    const outputChanged = !isFirstOutput && def.lastStatus !== stdout;
    def.lastStatus = stdout;

    // Fast-path: exact match against completionValues (skip Sonnet)
    if (def.completionValues && def.completionValues.includes(stdout)) {
      console.log(`[PollWatcher] Poll "${def.name}" completed via fast-path: ${stdout}`);
      await this.publishPollStatus(def, 'completed', stdout);
      await this.handleCompletion(def, stdout);
      return;
    }

    // Check timeout before potentially expensive Sonnet call
    if (def.attempts >= (def.maxAttempts || 120)) {
      console.log(`[PollWatcher] Poll "${def.name}" timed out after ${def.attempts} attempts`);
      await this.publishPollStatus(def, 'timeout', `Timed out after ${def.attempts} attempts`);
      await this.handleTimeout(def, `Timed out after ${def.attempts} attempts. Last status: ${stdout}`);
      return;
    }

    // Determine if we should run Sonnet interpretation this tick
    // First output always triggers interpretation so we get an immediate status update
    const isHeartbeat = def.heartbeatEvery && def.heartbeatEvery > 0 && def.attempts % def.heartbeatEvery === 0;
    const shouldInterpret = isFirstOutput || outputChanged || isHeartbeat;

    if (shouldInterpret) {
      const interpretation = await this.interpretWithSonnet(def, stdout);

      if (interpretation) {
        def.lastInterpretation = interpretation.progress;

        if (interpretation.isComplete) {
          const terminalType = interpretation.status === 'failed' ? 'failed' : 'completed';
          console.log(`[PollWatcher] Poll "${def.name}" ${terminalType} via Sonnet: ${interpretation.progress}`);
          await this.publishPollStatus(def, terminalType, interpretation.progress);

          if (terminalType === 'completed') {
            await this.handleCompletion(def, stdout);
          } else {
            await this.handleTimeout(def, `Job failed: ${interpretation.progress}. Raw output: ${stdout}`);
          }
          return;
        }

        // Not complete — publish progress update
        await this.publishPollStatus(def, 'update', interpretation.progress);
      } else if (isHeartbeat) {
        // Sonnet failed but it's a heartbeat tick — send a basic update
        await this.publishPollStatus(def, 'update', `Still watching... attempt ${def.attempts}/${def.maxAttempts}`);
      }
    }

    this.persistPollState(def);
  }

  async interpretWithSonnet(def: PollDefinition, rawOutput: string): Promise<SonnetInterpretation | null> {
    const truncatedOutput = rawOutput.length > 4000 ? rawOutput.substring(0, 4000) + '\n...(truncated)' : rawOutput;

    const prompt = `You are monitoring an async job called "${def.name}". Here is the latest output from the status check command:

---
${truncatedOutput}
---

Respond with ONLY a JSON object (no markdown, no explanation):
{"status": "running" | "completed" | "failed", "progress": "brief human-readable summary of current state", "isComplete": true/false}

Rules:
- "isComplete" must be true ONLY if the job has definitively finished (succeeded or failed). Do not mark as complete if the job is still in progress.
- "status" should be "completed" for success, "failed" for failure/error, "running" for in-progress.
- "progress" should be a concise summary (under 100 chars) suitable for a Slack status update.`;

    try {
      const result = await runClaudeCLI({
        prompt,
        model: 'sonnet',
        timeoutMs: SONNET_TIMEOUT_MS,
      });

      // Extract JSON from response (Sonnet might wrap in markdown)
      const jsonMatch = result.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        console.warn(`[PollWatcher] Sonnet response for "${def.name}" contained no JSON: ${result.substring(0, 200)}`);
        return null;
      }

      const parsed = JSON.parse(jsonMatch[0]) as SonnetInterpretation;

      if (!parsed.status || typeof parsed.isComplete !== 'boolean') {
        console.warn(`[PollWatcher] Sonnet response for "${def.name}" missing required fields`);
        return null;
      }

      console.log(`[PollWatcher] Sonnet interpretation for "${def.name}": status=${parsed.status} complete=${parsed.isComplete} progress="${parsed.progress}"`);
      return parsed;
    } catch (err) {
      console.error(`[PollWatcher] Sonnet interpretation failed for "${def.name}":`, err instanceof Error ? err.message : err);
      return null;
    }
  }

  private async handleCompletion(def: PollDefinition, status: string): Promise<void> {
    let result = status;

    if (def.resultCommand) {
      try {
        const { stdout: resultOutput } = await execAsync(def.resultCommand, {
          timeout: CHECK_COMMAND_TIMEOUT_MS,
          maxBuffer: CHECK_COMMAND_MAX_BUFFER,
          encoding: 'utf-8',
          shell: '/bin/bash',
          env: { ...process.env },
        });
        result = resultOutput.trim();
      } catch (err) {
        console.error(`[PollWatcher] Result command failed for "${def.name}":`, err instanceof Error ? err.message : err);
      }
    }

    const prompt = def.promptTemplate.replace(/\{\{result\}\}/g, result);

    const followup: InvestigationFollowup = {
      id: def.sessionId,
      botId: def.botId,
      prompt,
      slackUserId: def.createdBy || 'poll-watcher',
      slackUserName: 'PollWatcher',
      slackChannel: def.slackChannel,
      slackThreadTs: def.slackThreadTs,
      timestamp: new Date().toISOString(),
    };

    try {
      await this.nats.publish(Topics.investigationFollowup(def.sessionId), followup);
      console.log(`[PollWatcher] Published completion followup for "${def.name}"`);
      this.removePoll(def.name);
    } catch (err) {
      console.error(`[PollWatcher] Failed to publish followup for "${def.name}", will retry:`, err instanceof Error ? err.message : err);
      this.persistPollState(def);
    }
  }

  private async handleTimeout(def: PollDefinition, message: string): Promise<void> {
    const prompt = def.promptTemplate.replace(/\{\{result\}\}/g, `TIMEOUT: ${message}`);

    const followup: InvestigationFollowup = {
      id: def.sessionId,
      botId: def.botId,
      prompt,
      slackUserId: def.createdBy || 'poll-watcher',
      slackUserName: 'PollWatcher',
      slackChannel: def.slackChannel,
      slackThreadTs: def.slackThreadTs,
      timestamp: new Date().toISOString(),
    };

    try {
      await this.nats.publish(Topics.investigationFollowup(def.sessionId), followup);
      console.log(`[PollWatcher] Published timeout followup for "${def.name}"`);
      this.removePoll(def.name);
    } catch (err) {
      console.error(`[PollWatcher] Failed to publish timeout for "${def.name}":`, err instanceof Error ? err.message : err);
      this.persistPollState(def);
    }
  }

  private async publishPollStatus(def: PollDefinition, type: PollStatusEvent['type'], status: string): Promise<void> {
    const createdAt = new Date(def.createdAt).getTime();
    const elapsedSeconds = Math.round((Date.now() - createdAt) / 1000);

    const event: PollStatusEvent = {
      pollName: def.name,
      sessionId: def.sessionId,
      type,
      status,
      progress: def.lastInterpretation || status,
      elapsedSeconds,
      expectedDurationSeconds: def.expectedDurationSeconds,
      slackChannel: def.slackChannel,
      slackThreadTs: def.slackThreadTs,
      botId: def.botId,
      timestamp: new Date().toISOString(),
    };

    try {
      await this.nats.publish(Topics.pollStatus(), event);
      console.log(`[PollWatcher] Published ${type} status for "${def.name}": ${status.substring(0, 100)}`);
    } catch (err) {
      console.error(`[PollWatcher] Failed to publish poll status for "${def.name}":`, err instanceof Error ? err.message : err);
    }
  }

  private persistPollState(def: PollDefinition): void {
    const filename = `${def.name}.json`;
    const filePath = path.join(this.pollDir, filename);
    try {
      this.selfWrittenFiles.add(filename);
      fs.writeFileSync(filePath, JSON.stringify(def, null, 2));
    } catch (err) {
      this.selfWrittenFiles.delete(filename);
      console.error(`[PollWatcher] Failed to persist state for "${def.name}":`, err instanceof Error ? err.message : err);
    }
  }

  private removePoll(name: string): void {
    const entry = this.polls.get(name);
    if (entry) {
      clearInterval(entry.interval);
      this.polls.delete(name);
    }

    const filename = `${name}.json`;
    const filePath = path.join(this.pollDir, filename);
    try {
      if (fs.existsSync(filePath)) {
        this.selfWrittenFiles.add(filename);
        fs.unlinkSync(filePath);
        console.log(`[PollWatcher] Deleted poll file: ${filename}`);
      }
    } catch (err) {
      console.error(`[PollWatcher] Failed to delete poll file "${name}":`, err instanceof Error ? err.message : err);
    }
  }
}
