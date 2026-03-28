/**
 * Cost Tracker
 *
 * Tracks and reports costs across the investigation lifecycle.
 * Creates/updates sticky PR comments and writes GH Actions job summaries.
 */

import { execSync } from 'child_process';
import { appendFileSync } from 'fs';
import { CostEntry, CostReport, RunSummary } from './types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const COST_TRACKER_ANCHOR = '<!-- agent0-cost-tracker -->';

// ---------------------------------------------------------------------------
// Formatting Helpers
// ---------------------------------------------------------------------------

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}

function formatAction(action: CostEntry['action']): string {
  switch (action) {
    case 'initial_investigation':
      return 'Initial investigation';
    case 'review_revision':
      return 'Review revision';
    case 'followup':
      return 'Follow-up';
    case 'learn':
      return 'Learning extraction';
    default:
      return action;
  }
}

// ---------------------------------------------------------------------------
// Cost Report Building
// ---------------------------------------------------------------------------

export function buildCostReport(
  fingerprint: string,
  entries: CostEntry[],
): CostReport {
  return {
    errorFingerprint: fingerprint,
    investigations: entries,
    totalCostUsd: entries.reduce((sum, e) => sum + e.costUsd, 0),
    totalInputTokens: entries.reduce((sum, e) => sum + e.inputTokens, 0),
    totalOutputTokens: entries.reduce((sum, e) => sum + e.outputTokens, 0),
    totalTurns: entries.reduce((sum, e) => sum + e.turns, 0),
  };
}

// ---------------------------------------------------------------------------
// Markdown Table Generation
// ---------------------------------------------------------------------------

export function buildCostTable(entries: CostEntry[]): string {
  const lines: string[] = [
    '## Agent0 Investigation Cost',
    '',
    '| Interaction | Cost | Input Tokens | Output Tokens | Turns | Duration |',
    '|---|---|---|---|---|---|',
  ];

  for (const entry of entries) {
    lines.push(
      `| ${formatAction(entry.action)} | ${formatUsd(entry.costUsd)} | ${formatTokens(entry.inputTokens)} | ${formatTokens(entry.outputTokens)} | ${entry.turns} | ${formatDuration(entry.durationMs)} |`,
    );
  }

  // Cumulative row
  const report = buildCostReport('', entries);
  const totalDurationMs = entries.reduce((sum, e) => sum + e.durationMs, 0);
  lines.push(
    `| **Cumulative** | **${formatUsd(report.totalCostUsd)}** | **${formatTokens(report.totalInputTokens)}** | **${formatTokens(report.totalOutputTokens)}** | **${report.totalTurns}** | **${formatDuration(totalDurationMs)}** |`,
  );

  // Model breakdown
  const allModelUsage: Record<string, { inputTokens: number; outputTokens: number }> = {};
  for (const entry of entries) {
    for (const [model, usage] of Object.entries(entry.modelUsage)) {
      if (!allModelUsage[model]) {
        allModelUsage[model] = { inputTokens: 0, outputTokens: 0 };
      }
      allModelUsage[model].inputTokens += usage.inputTokens;
      allModelUsage[model].outputTokens += usage.outputTokens;
    }
  }

  if (Object.keys(allModelUsage).length > 0) {
    // Use the sum of model-level tokens as denominator (includes cache/thinking tokens
    // that may not appear in the aggregate usage.input_tokens/output_tokens)
    const modelTotalTokens = Object.values(allModelUsage).reduce(
      (sum, u) => sum + u.inputTokens + u.outputTokens, 0,
    );
    const breakdown = Object.entries(allModelUsage)
      .map(([model, usage]) => {
        const modelTokens = usage.inputTokens + usage.outputTokens;
        const pct = modelTotalTokens > 0
          ? Math.round((modelTokens / modelTotalTokens) * 100)
          : 0;
        return `${model} (${pct}%)`;
      })
      .join(', ');
    lines.push('', `Model breakdown: ${breakdown}`);
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Sticky Comment Parsing
// ---------------------------------------------------------------------------

export function parseCostEntriesFromComment(commentBody: string): CostEntry[] {
  const entries: CostEntry[] = [];
  const lines = commentBody.split('\n');

  for (const line of lines) {
    // Match table rows: | Action | $X.XX | Nk | Nk | N | Nm Ns |
    const match = line.match(
      /^\|\s*(.+?)\s*\|\s*\$([0-9.]+)\s*\|\s*([\d.]+[kM]?)\s*\|\s*([\d.]+[kM]?)\s*\|\s*(\d+)\s*\|\s*(.+?)\s*\|$/,
    );
    if (!match) continue;

    const action = match[1].replace(/\*\*/g, '').trim();
    if (action === 'Interaction' || action === 'Cumulative') continue;

    const parseTokenCount = (s: string): number => {
      if (s.endsWith('M')) return parseFloat(s) * 1_000_000;
      if (s.endsWith('k')) return parseFloat(s) * 1_000;
      return parseInt(s, 10);
    };

    const parseDuration = (s: string): number => {
      const parts = s.trim().match(/(?:(\d+)m\s*)?(\d+)s/);
      if (!parts) return 0;
      return ((parseInt(parts[1] || '0', 10)) * 60 + parseInt(parts[2], 10)) * 1000;
    };

    const actionType = action.startsWith('Initial')
      ? 'initial_investigation'
      : action.startsWith('Review')
        ? 'review_revision'
        : action.startsWith('Follow')
          ? 'followup'
          : 'initial_investigation';

    entries.push({
      timestamp: new Date().toISOString(),
      action: actionType as CostEntry['action'],
      costUsd: parseFloat(match[2]),
      inputTokens: parseTokenCount(match[3]),
      outputTokens: parseTokenCount(match[4]),
      turns: parseInt(match[5], 10),
      modelUsage: {},
      durationMs: parseDuration(match[6]),
    });
  }

  return entries;
}

// ---------------------------------------------------------------------------
// PR Comment Management
// ---------------------------------------------------------------------------

function ghExec(args: string, cwd?: string): string {
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- gh CLI with hardcoded commands, runs only in GHA runner
    return execSync(`gh ${args}`, {
      encoding: 'utf-8',
      cwd,
      env: { ...process.env, GH_PAGER: '' },
      timeout: 30_000,
    }).trim();
  } catch (err) {
    console.error(`gh command failed: gh ${args}`, err);
    return '';
  }
}

function findCostComment(prNumber: number, cwd?: string): { id: number; body: string } | null {
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- prNumber is integer, COST_TRACKER_ANCHOR is a constant
    const result = execSync(
      `gh api repos/{owner}/{repo}/issues/${prNumber}/comments --jq '.[] | select(.body | contains("${COST_TRACKER_ANCHOR}")) | {id: .id, body: .body}'`,
      { encoding: 'utf-8', cwd, env: { ...process.env, GH_PAGER: '' }, timeout: 30_000 },
    ).trim();
    if (result) {
      return JSON.parse(result);
    }
  } catch {
    // Comment not found
  }
  return null;
}

export function postOrUpdateCostComment(
  prNumber: number,
  newEntry: CostEntry,
  cwd?: string,
  sessionId?: string,
): void {
  const existing = findCostComment(prNumber, cwd);

  let allEntries: CostEntry[];
  if (existing) {
    // Parse existing entries and append new one
    allEntries = parseCostEntriesFromComment(existing.body);
    allEntries.push(newEntry);
  } else {
    allEntries = [newEntry];
  }

  // Extract existing session ID from comment if present
  const existingSessionId = existing?.body.match(/<!-- agent0-session: (.+?) -->/)?.[1];
  const effectiveSessionId = sessionId || existingSessionId;

  let body = `${COST_TRACKER_ANCHOR}\n${buildCostTable(allEntries)}`;
  if (effectiveSessionId) {
    body += `\n\n<!-- agent0-session: ${effectiveSessionId} -->\n<sub>Session: \`${effectiveSessionId}\`</sub>`;
  }
  const escapedBody = body.replace(/'/g, "'\\''");

  if (existing) {
    // Update existing comment
    ghExec(
      `api repos/{owner}/{repo}/issues/comments/${existing.id} -X PATCH -f body='${escapedBody}'`,
      cwd,
    );
  } else {
    // Create new comment
    ghExec(`pr comment ${prNumber} --body '${escapedBody}'`, cwd);
  }
}

// ---------------------------------------------------------------------------
// Job Summary
// ---------------------------------------------------------------------------

function prLink(repo: string, prNumber: number): string {
  return `[#${prNumber}](https://github.com/${repo}/pull/${prNumber})`;
}

const OUTCOME_ICONS: Record<string, string> = {
  pr_created: '✅',
  ticket_created: '🔍',
  skipped: '⏭️',
  error: '❌',
};

function buildRunSummaryMarkdown(summary: RunSummary): string {
  const lines: string[] = [];
  const repo = summary.repo;

  if (summary.mode === 'cron') {
    if (summary.investigations.length === 0) {
      // Nothing investigated
      if (summary.errorsFetched === 0) {
        lines.push('No errors found in Datadog.');
      } else {
        lines.push(
          `Scanned ${summary.errorsFetched} errors from Datadog — all ${summary.duplicatesSkipped} were already addressed.`,
        );
      }
    } else {
      // Report each investigation outcome
      for (const inv of summary.investigations) {
        const icon = OUTCOME_ICONS[inv.outcome] || '❓';
        const shortTitle = inv.title.length > 80 ? inv.title.slice(0, 80) + '...' : inv.title;
        const ticketRef = inv.linearTicketIdentifier && inv.linearTicketUrl
          ? ` ([${inv.linearTicketIdentifier}](${inv.linearTicketUrl}))`
          : '';

        if (inv.outcome === 'pr_created' && inv.prNumber) {
          lines.push(`${icon} **Fixed**: \`${shortTitle}\` → ${prLink(repo, inv.prNumber)}${ticketRef}`);
        } else if (inv.outcome === 'ticket_created' && inv.linearTicketUrl) {
          lines.push(`${icon} **Needs human attention**: \`${shortTitle}\` → [${inv.linearTicketIdentifier}](${inv.linearTicketUrl})`);
        } else if (inv.outcome === 'error') {
          lines.push(`${icon} **Failed**: \`${shortTitle}\` — ${inv.summary}${ticketRef}`);
        } else {
          lines.push(`${icon} **Investigated**: \`${shortTitle}\` — ${inv.summary}${ticketRef}`);
        }
      }

      if (summary.duplicatesSkipped > 0) {
        lines.push('');
        lines.push(`_${summary.duplicatesSkipped} already-addressed error(s) skipped._`);
      }
    }

    // Collapsible debug details
    const debugLines: string[] = [
      '',
      '<details>',
      '<summary>Run Details</summary>',
      '',
      `| | |`,
      `|---|---|`,
      `| **Errors fetched** | ${summary.errorsFetched} |`,
      `| **Duplicates skipped** | ${summary.duplicatesSkipped} |`,
      `| **Investigations** | ${summary.investigations.length} |`,
    ];

    for (const inv of summary.investigations) {
      if (inv.fingerprint) {
        debugLines.push(`| **${inv.title.slice(0, 40)}** | \`${inv.fingerprint}\` |`);
      }
    }

    debugLines.push('', '</details>');
    lines.push(...debugLines);
  } else if (summary.mode === 'pr_review') {
    const inv = summary.investigations[0];
    if (inv) {
      const pr = inv.prNumber ? prLink(repo, inv.prNumber) : `PR #${inv.prNumber}`;
      lines.push(`**Review response** on ${pr}: ${inv.summary}`);
    }
  } else if (summary.mode === 'learn') {
    const inv = summary.investigations[0];
    if (inv) {
      lines.push(inv.summary);
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function writeJobSummary(
  entries: CostEntry[],
  summary?: RunSummary,
  summaryPath?: string,
): void {
  const path = summaryPath || process.env.GITHUB_STEP_SUMMARY;
  if (!path) {
    console.warn('GITHUB_STEP_SUMMARY not set, skipping job summary');
    return;
  }

  const lines: string[] = [
    '## Agent0 Error Patrol Summary',
    '',
  ];

  // Always include a human-readable summary of what happened
  if (summary) {
    lines.push(buildRunSummaryMarkdown(summary));
  }

  // Include cost table if there are cost entries
  if (entries.length > 0) {
    lines.push(buildCostTable(entries));
    lines.push('');
  }

  // If we somehow have nothing at all, still write something
  if (!summary && entries.length === 0) {
    lines.push('No errors required investigation in this run.');
    lines.push('');
  }

  try {
    appendFileSync(path, lines.join('\n'));
  } catch (err) {
    console.error('Failed to write job summary:', err);
  }
}
