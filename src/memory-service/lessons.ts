/**
 * Lessons Generator
 *
 * Runs after each session completes. Takes the session summary, identifies any
 * corrections or learnings, and incrementally updates lessons.md.
 *
 * The lessons file is loaded into every new session so the agent can avoid
 * repeating past mistakes (self-improvement loop).
 *
 * Persists to the memory git repo and pushes to the daemon via NATS.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import Anthropic from '@anthropic-ai/sdk';
import { NATSClient, Topics } from '../nats';
import type {
  ContextFileReadRequest,
  ContextFileReadResponse,
  ContextFileWriteRequest,
  ContextFileWriteResponse,
} from '../nats/types';

export interface LessonsConfig {
  memoryRepoPath: string;
  model: string;
  apiKey?: string;
  maxOutputTokens: number;
  timeoutMs: number;
  natsTimeoutMs: number;
}

const DEFAULT_CONFIG: LessonsConfig = {
  memoryRepoPath: process.env.MEMORY_PATH || '/memory',
  model: process.env.LESSONS_MODEL || 'claude-sonnet-4-20250514',
  apiKey: process.env.ANTHROPIC_API_KEY,
  maxOutputTokens: 2048,
  timeoutMs: 60_000,
  natsTimeoutMs: 5_000,
};

export interface LessonsResult {
  success: boolean;
  updated: boolean;
  lessonsAdded: number;
  durationMs: number;
  error?: string;
}

export class LessonsGenerator {
  private config: LessonsConfig;
  private nats: NATSClient;

  constructor(nats: NATSClient, config: Partial<LessonsConfig> = {}) {
    this.nats = nats;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Analyze a completed session and update lessons.md if corrections or
   * learnings were found. Uses a smaller/cheaper model since this runs frequently.
   */
  async processSession(sessionSummary: string, sessionId: string): Promise<LessonsResult> {
    const t0 = Date.now();
    console.log(`[Lessons] Processing session ${sessionId.substring(0, 8)}...`);

    try {
      if (!sessionSummary || sessionSummary.length < 50) {
        console.log('[Lessons] Session summary too short — skipping');
        return { success: true, updated: false, lessonsAdded: 0, durationMs: Date.now() - t0 };
      }

      const currentLessons = await this.readContextFile('lessons.md');
      const result = await this.callLlm(sessionSummary, currentLessons);

      if (result === null) {
        return { success: false, updated: false, lessonsAdded: 0, durationMs: Date.now() - t0, error: 'LLM returned empty or failed' };
      }

      if (result === 'NO_CHANGE') {
        console.log('[Lessons] No new lessons from this session');
        return { success: true, updated: false, lessonsAdded: 0, durationMs: Date.now() - t0 };
      }

      const lessonsAdded = this.countNewLessons(currentLessons, result);
      await this.writeContextFile('lessons.md', result);
      this.persistToGit(result);

      const durationMs = Date.now() - t0;
      console.log(`[Lessons] Updated: ${lessonsAdded} new lessons (${durationMs}ms)`);

      return { success: true, updated: true, lessonsAdded, durationMs };
    } catch (err) {
      const durationMs = Date.now() - t0;
      const error = err instanceof Error ? err.message : String(err);
      console.error('[Lessons] Failed:', error);
      return { success: false, updated: false, lessonsAdded: 0, durationMs, error };
    }
  }

  private async callLlm(sessionSummary: string, currentLessons: string): Promise<string | null> {
    const systemPrompt = `You are maintaining a lessons-learned file for Agent0, an AI engineering assistant.

This file is loaded at the START of every new session so the agent can avoid repeating past mistakes.

RULES:
1. START from the existing lessons.md below. Preserve ALL existing lessons.
2. Analyze the session summary for corrections, mistakes, or learnings.
3. Only ADD a new lesson if:
   - The user corrected the agent's behavior
   - The agent discovered a non-obvious pattern or gotcha
   - A tool/approach failed and a better alternative was found
   - The agent made an incorrect assumption that was corrected
4. Do NOT add trivial observations, successful outcomes, or generic best practices.
5. Each lesson should be actionable: "When X happens, do Y instead of Z"
6. Group lessons by category (## sections).
7. If no meaningful lessons can be extracted, respond with ONLY "NO_CHANGE".
8. Keep total file under ~${this.config.maxOutputTokens * 3} characters. If trimming is needed, evict the oldest/least-useful lessons.
9. Output the complete updated file in markdown.`;

    const userMessage = `## EXISTING lessons.md
${currentLessons || '(empty — no lessons yet)'}

## SESSION SUMMARY (analyze for corrections and learnings)
${sessionSummary.length > 8000 ? sessionSummary.slice(0, 8000) + '\n...(truncated)' : sessionSummary}

Produce the updated lessons.md file. Add new lessons ONLY if the session contains meaningful corrections or learnings.`;

    try {
      const client = new Anthropic({ apiKey: this.config.apiKey });
      const message = await client.messages.create({
        model: this.config.model,
        max_tokens: this.config.maxOutputTokens,
        temperature: 0.2,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
      });

      const textBlock = message.content.find((b) => b.type === 'text');
      return textBlock?.text?.trim() || null;
    } catch (err) {
      console.error('[Lessons] LLM call failed:', err instanceof Error ? err.message : err);
      return null;
    }
  }

  private countNewLessons(oldContent: string, newContent: string): number {
    const countBullets = (text: string) =>
      text.split('\n').filter(l => l.trim().startsWith('- ')).length;
    const oldCount = oldContent ? countBullets(oldContent) : 0;
    const newCount = countBullets(newContent);
    return Math.max(0, newCount - oldCount);
  }

  private persistToGit(content: string): void {
    try {
      const lessonsDir = path.join(this.config.memoryRepoPath, 'lessons');
      if (!fs.existsSync(lessonsDir)) {
        fs.mkdirSync(lessonsDir, { recursive: true });
      }

      const filePath = path.join(lessonsDir, 'lessons.md');
      fs.writeFileSync(filePath, content, 'utf-8');

      const relPath = path.relative(this.config.memoryRepoPath, filePath);
      const gitOpts = { cwd: this.config.memoryRepoPath, timeout: 30_000, stdio: 'pipe' as const };
      const gitArgs = ['-c', 'user.name=agent0-memory-service', '-c', 'user.email=agent0@fanatics.com'];
      execFileSync('git', [...gitArgs, 'add', relPath], gitOpts);
      execFileSync('git', [...gitArgs, 'commit', '-m', 'lessons: update from session', '--no-verify'], gitOpts);
      execFileSync('git', [...gitArgs, 'pull', '--rebase'], gitOpts);
      execFileSync('git', [...gitArgs, 'push'], gitOpts);
      console.log('[Lessons] Committed to git');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('nothing to commit')) return;
      console.warn('[Lessons] Git persist failed (non-fatal):', msg.slice(0, 200));
    }
  }

  /**
   * Append a single lesson in real-time (called by the agent mid-session when corrected).
   * Reads the current file, appends the new bullet under the right category, writes back.
   */
  async appendLesson(lesson: string, category = 'General'): Promise<{ success: boolean; error?: string }> {
    try {
      let current = await this.readContextFile('lessons.md');

      if (!current) {
        current = '# Lessons Learned\n';
      }

      const sectionHeader = `## ${category}`;
      const bullet = `- ${lesson}`;

      if (current.includes(sectionHeader)) {
        const idx = current.indexOf(sectionHeader);
        const afterHeader = idx + sectionHeader.length;
        const nextSectionIdx = current.indexOf('\n## ', afterHeader);
        const insertAt = nextSectionIdx === -1 ? current.length : nextSectionIdx;
        current = current.slice(0, insertAt).trimEnd() + '\n' + bullet + '\n' + current.slice(insertAt);
      } else {
        current = current.trimEnd() + '\n\n' + sectionHeader + '\n' + bullet + '\n';
      }

      await this.writeContextFile('lessons.md', current);
      this.persistToGit(current);

      console.log(`[Lessons] Appended lesson under "${category}": ${lesson.slice(0, 80)}`);
      return { success: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error('[Lessons] appendLesson failed:', error);
      return { success: false, error };
    }
  }

  private async readContextFile(file: 'lessons.md'): Promise<string> {
    try {
      const res = await this.nats.request<ContextFileReadRequest, ContextFileReadResponse>(
        Topics.contextFileRead(),
        { file },
        { timeout: this.config.natsTimeoutMs }
      );
      return res.success ? (res.content || '') : '';
    } catch {
      return '';
    }
  }

  private async writeContextFile(file: 'lessons.md', content: string): Promise<void> {
    const res = await this.nats.request<ContextFileWriteRequest, ContextFileWriteResponse>(
      Topics.contextFileWrite(),
      { file, content },
      { timeout: this.config.natsTimeoutMs }
    );
    if (!res.success) {
      throw new Error(`Failed to write ${file} to daemon: ${res.error}`);
    }
    console.log(`[Lessons] Wrote ${file} to daemon (${content.length} chars)`);
  }
}
