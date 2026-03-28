/**
 * Nightly Synthesis
 *
 * Reads recent Slack memory summaries, fetches the current operational-context.md
 * and directives.md from the daemon via NATS, then synthesizes updated operational
 * context and pushes it back to the daemon.
 *
 * Uses Claude (Anthropic API) for high-quality synthesis. This runs once daily
 * so cost is negligible while quality is critical — the output is loaded into
 * every Agent0 session as supplemental context.
 *
 * The daemon owns /root/.claude/ — this job only reads/writes through NATS.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import Anthropic from '@anthropic-ai/sdk';
import { NATSClient, Topics } from '../nats';
import type {
  MemorySynthesisResponse,
  MemorySynthesisDiff,
  ContextFileReadRequest,
  ContextFileReadResponse,
  ContextFileWriteRequest,
  ContextFileWriteResponse,
} from '../nats/types';

export interface SynthesisConfig {
  /** Root of the memory git repo (for reading Slack summaries + git commit) */
  memoryRepoPath: string;
  /** How many days of Slack summaries to include */
  slackLookbackDays: number;
  /** Anthropic model for synthesis */
  model: string;
  /** Anthropic API key (reads from ANTHROPIC_API_KEY env if not provided) */
  apiKey?: string;
  /** Max tokens for synthesis output */
  maxOutputTokens: number;
  /** Timeout for Anthropic call (ms) */
  timeoutMs: number;
  /** Timeout for NATS requests to daemon (ms) */
  natsTimeoutMs: number;
  /** Path to file tracking last synthesis timestamp */
  lastRunFile: string;
}

const DEFAULT_CONFIG: SynthesisConfig = {
  memoryRepoPath: process.env.MEMORY_PATH || '/memory',
  slackLookbackDays: 7,
  model: process.env.SYNTHESIS_MODEL || 'claude-opus-4-20250514',
  apiKey: process.env.ANTHROPIC_API_KEY,
  maxOutputTokens: 4096,
  timeoutMs: 120_000,
  natsTimeoutMs: 5_000,
  lastRunFile: path.join(process.env.MEMORY_PATH || '/memory', '.synthesis-last-run'),
};

export class SynthesisJob {
  private config: SynthesisConfig;
  private nats: NATSClient;

  constructor(nats: NATSClient, config: Partial<SynthesisConfig> = {}) {
    this.nats = nats;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Run the synthesis: gather inputs, call LLM, push CLAUDE.md to daemon.
   */
  async run(force = false): Promise<MemorySynthesisResponse> {
    const t0 = Date.now();
    console.log('[Synthesis] Starting nightly synthesis...');

    try {
      const lastRunMs = this.getLastRunTimestamp();
      const slackSummaries = this.gatherSlackSummaries();
      const newSummaries = this.countNewSince(lastRunMs);
      const currentContext = await this.readContextFile('operational-context.md');
      const directivesMd = await this.readContextFile('directives.md');

      if (!force && newSummaries === 0) {
        console.log('[Synthesis] No new summaries since last run — skipping');
        return { success: true, durationMs: Date.now() - t0 };
      }

      console.log(`[Synthesis] Gathered ${slackSummaries.length} summaries (${newSummaries} new since last run)`);

      const synthesized = await this.callLlm(slackSummaries, currentContext, directivesMd);

      if (!synthesized) {
        return { success: false, durationMs: Date.now() - t0, error: 'LLM returned empty' };
      }

      if (synthesized === 'NO_CHANGE') {
        console.log('[Synthesis] Model determined no changes needed');
        this.saveLastRunTimestamp();
        return { success: true, durationMs: Date.now() - t0 };
      }

      const date = new Date().toISOString().split('T')[0];
      const output = `# Agent0 Operational Context (auto-generated ${date})\n\n${synthesized.trim()}\n`;

      const diff = this.computeDiff(currentContext, output);

      await this.writeContextFile('operational-context.md', output);
      this.persistToGit(output, date);
      this.saveLastRunTimestamp();

      const durationMs = Date.now() - t0;
      const tokensGenerated = Math.ceil(output.length / 4);
      console.log(`[Synthesis] Complete: ${tokensGenerated} approx tokens in ${durationMs}ms`);

      return {
        success: true,
        tokensGenerated,
        durationMs,
        diff,
        slackSummaryCount: slackSummaries.length,
      };
    } catch (err) {
      const durationMs = Date.now() - t0;
      const error = err instanceof Error ? err.message : String(err);
      console.error('[Synthesis] Failed:', error);
      return { success: false, durationMs, error };
    }
  }

  /**
   * Read recent Slack memory summary .md files from the memory repo.
   */
  private gatherSlackSummaries(): string[] {
    const summaries: string[] = [];
    const cutoff = Date.now() - this.config.slackLookbackDays * 24 * 60 * 60 * 1000;
    const slackDir = path.join(this.config.memoryRepoPath, 'slack');

    try {
      if (!fs.existsSync(slackDir)) return summaries;

      this.walkMdFiles(slackDir, cutoff, summaries);
    } catch (err) {
      console.warn('[Synthesis] Error reading Slack summaries:', err instanceof Error ? err.message : err);
    }

    return summaries.slice(0, 30);
  }

  /**
   * Count how many Slack summary files were modified since a given timestamp.
   * Used to decide whether new data warrants a synthesis run.
   */
  private countNewSince(sinceMs: number): number {
    const slackDir = path.join(this.config.memoryRepoPath, 'slack');
    if (!fs.existsSync(slackDir)) return 0;
    const counter = { count: 0 };
    this.countMdFilesSince(slackDir, sinceMs, counter);
    return counter.count;
  }

  private countMdFilesSince(dir: string, sinceMs: number, counter: { count: number }): void {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory() && entry.name !== 'raw') {
          this.countMdFilesSince(full, sinceMs, counter);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          try {
            if (fs.statSync(full).mtimeMs > sinceMs) counter.count++;
          } catch { /* skip */ }
        }
      }
    } catch { /* skip */ }
  }

  private getLastRunTimestamp(): number {
    try {
      if (fs.existsSync(this.config.lastRunFile)) {
        const ts = parseInt(fs.readFileSync(this.config.lastRunFile, 'utf-8').trim(), 10);
        if (!isNaN(ts)) return ts;
      }
    } catch { /* ignore */ }
    return 0;
  }

  private saveLastRunTimestamp(): void {
    try {
      const dir = path.dirname(this.config.lastRunFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.config.lastRunFile, String(Date.now()), 'utf-8');
    } catch { /* non-fatal */ }
  }

  private walkMdFiles(dir: string, cutoff: number, out: string[]): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'raw') {
        this.walkMdFiles(full, cutoff, out);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const stat = fs.statSync(full);
          if (stat.mtimeMs >= cutoff) {
            const content = fs.readFileSync(full, 'utf-8');
            const truncated = content.length > 1500 ? content.slice(0, 1500) + '...' : content;
            out.push(truncated);
          }
        } catch {
          // skip
        }
      }
    }
  }

  private async callLlm(
    slackSummaries: string[],
    currentContext: string,
    directivesMd: string,
  ): Promise<string | null> {
    const slackBlock = slackSummaries.length > 0
      ? `## Recent Slack Summaries (last ${this.config.slackLookbackDays} days)\n\n${slackSummaries.map((s, i) => `### Summary ${i + 1}\n${s}`).join('\n\n')}`
      : '(No recent Slack summaries)';

    const systemPrompt = `You are updating the operational context for Agent0, an engineering investigation bot for Fanatics Live/Collect.

This document is loaded into EVERY new Agent0 session as supplemental operational context. Your job is to INCREMENTALLY UPDATE the existing document — not rewrite it from scratch.

RULES:
1. START from the existing operational-context.md below. It is your baseline.
2. KEEP items that are still relevant — do NOT drop content just because it wasn't mentioned today.
3. ADD new patterns, issues, or deployments from today's inputs.
4. EVICT only items that are clearly stale (resolved issues, old deployments superseded by newer ones, patterns that stopped occurring).
5. Do NOT duplicate anything in the user directives section.
6. Stay under ~${this.config.maxOutputTokens * 4} characters (~${this.config.maxOutputTokens} tokens). If you need to trim, evict oldest/least-relevant items first.
7. Use markdown sections: ## Recent Patterns, ## Active Issues, ## Recent Deployments, ## Frequently Asked
8. Be concise and actionable — bullet points, not paragraphs.
9. Output markdown only, no title heading.
10. If the existing document already covers everything in the inputs and nothing needs to change, respond with ONLY the text "NO_CHANGE" — do not rephrase, reorder, or reformat the existing document just for the sake of producing output.`;

    const userMessage = `## EXISTING operational-context.md (your baseline — preserve what's still relevant)
${currentContext || '(empty — first synthesis)'}

## User Directives (DO NOT duplicate these)
${directivesMd || '(none)'}

${slackBlock}

Now produce the updated operational context document. Preserve existing items that are still relevant, merge in new learnings, and evict only what's clearly stale.`;

    try {
      const client = new Anthropic({ apiKey: this.config.apiKey });
      const message = await client.messages.create({
        model: this.config.model,
        max_tokens: this.config.maxOutputTokens,
        temperature: 0.3,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
      });

      const textBlock = message.content.find((b) => b.type === 'text');
      return textBlock?.text?.trim() || null;
    } catch (err) {
      console.error('[Synthesis] LLM call failed:', err instanceof Error ? err.message : err);
      return null;
    }
  }

  private persistToGit(content: string, date: string): void {
    try {
      const synthDir = path.join(this.config.memoryRepoPath, 'synthesis');
      if (!fs.existsSync(synthDir)) {
        fs.mkdirSync(synthDir, { recursive: true });
      }

      const filePath = path.join(synthDir, 'operational-context.md');
      fs.writeFileSync(filePath, content, 'utf-8');

      const relPath = path.relative(this.config.memoryRepoPath, filePath);
      const gitOpts = { cwd: this.config.memoryRepoPath, timeout: 30_000, stdio: 'pipe' as const };
      const gitArgs = ['-c', 'user.name=agent0-memory-service', '-c', 'user.email=agent0@fanatics.com'];
      execFileSync('git', [...gitArgs, 'add', relPath], gitOpts);
      execFileSync('git', [...gitArgs, 'commit', '-m', `synthesis: ${date}`, '--no-verify'], gitOpts);
      execFileSync('git', [...gitArgs, 'pull', '--rebase'], gitOpts);
      execFileSync('git', [...gitArgs, 'push'], gitOpts);
      console.log('[Synthesis] Committed to git');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('nothing to commit')) return;
      console.warn('[Synthesis] Git persist failed (non-fatal):', msg.slice(0, 200));
    }
  }

  /**
   * Compute a human-readable diff between old and new CLAUDE.md.
   */
  computeDiff(oldContent: string, newContent: string): MemorySynthesisDiff {
    const extractItems = (content: string): Set<string> => {
      const items = new Set<string>();
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('- ')) {
          items.add(trimmed);
        }
      }
      return items;
    };

    const oldItems = extractItems(oldContent);
    const newItems = extractItems(newContent);

    const added: string[] = [];
    const removed: string[] = [];
    let unchanged = 0;

    for (const item of newItems) {
      if (oldItems.has(item)) {
        unchanged++;
      } else {
        added.push(item.replace(/^- /, ''));
      }
    }
    for (const item of oldItems) {
      if (!newItems.has(item)) {
        removed.push(item.replace(/^- /, ''));
      }
    }

    return { added, removed, unchanged };
  }

  private async readContextFile(file: 'directives.md' | 'operational-context.md'): Promise<string> {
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

  private async writeContextFile(file: 'directives.md' | 'operational-context.md', content: string): Promise<void> {
    const res = await this.nats.request<ContextFileWriteRequest, ContextFileWriteResponse>(
      Topics.contextFileWrite(),
      { file, content },
      { timeout: this.config.natsTimeoutMs }
    );
    if (!res.success) {
      throw new Error(`Failed to write ${file} to daemon: ${res.error}`);
    }
    console.log(`[Synthesis] Wrote ${file} to daemon (${content.length} chars)`);
  }
}
