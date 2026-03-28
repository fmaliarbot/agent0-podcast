/**
 * Deduplicator
 *
 * Checks Linear tickets and GitHub PRs to avoid investigating the same error twice.
 * Three dedup strategies:
 *   1. Fingerprint match in PR body: <!-- agent0-error-id: {fingerprint} -->
 *   2. Fingerprint match in Linear ticket description
 *   3. File overlap: stacktrace files vs files touched by open agent0 PRs
 *
 * Also handles review round counting from PR cost comments.
 */

import { execSync } from 'child_process';
import { ActionConfig, DatadogError, DeduplicationResult, PRWithFiles } from './types';
import { searchTicketByFingerprint } from './linear-integration';
import { log } from './logger';

// ---------------------------------------------------------------------------
// Shell helpers
// ---------------------------------------------------------------------------

function ghJson(args: string, cwd?: string): unknown {
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- gh CLI with hardcoded commands, runs only in GHA runner
    const result = execSync(`gh ${args}`, {
      encoding: 'utf-8',
      cwd,
      env: { ...process.env, GH_PAGER: '' },
      timeout: 30_000,
    });
    return JSON.parse(result.trim() || '[]');
  } catch (err) {
    console.error(`gh command failed: gh ${args}`, err);
    return [];
  }
}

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

// ---------------------------------------------------------------------------
// Stacktrace File Extraction
// ---------------------------------------------------------------------------

/**
 * Extract file paths from a stacktrace string.
 * Supports Elixir, JavaScript/Node, Go, Python, Ruby, and Java formats.
 */
export function extractFilesFromStacktrace(stacktrace?: string): string[] {
  if (!stacktrace) return [];

  const files = new Set<string>();

  // Elixir: (Module) file.ex:123
  // e.g.   (live_api 0.1.0) lib/zero/accounts.ex:42: Zero.Accounts.get_user!/1
  const elixirRegex = /\b(lib\/[\w/.-]+\.(?:ex|exs))/g;
  let match;
  while ((match = elixirRegex.exec(stacktrace)) !== null) {
    files.add(match[1]);
  }

  // JavaScript/Node: at Something (/path/to/file.js:123:45) or at /path/to/file.ts:123
  const jsRegex = /(?:at\s+.*?\(|at\s+)((?:\/|src\/|lib\/|app\/)[\w/.-]+\.(?:ts|js|tsx|jsx|mjs|cjs))(?::\d+){1,2}/g;
  while ((match = jsRegex.exec(stacktrace)) !== null) {
    // Normalize absolute paths to relative
    let file = match[1];
    const srcIdx = file.indexOf('src/');
    if (srcIdx > 0) file = file.slice(srcIdx);
    const libIdx = file.indexOf('lib/');
    if (libIdx > 0) file = file.slice(libIdx);
    files.add(file);
  }

  // Go: /path/to/file.go:123
  const goRegex = /\b((?:cmd|internal|pkg|api|server|handlers?)\/[\w/.-]+\.go)/g;
  while ((match = goRegex.exec(stacktrace)) !== null) {
    files.add(match[1]);
  }

  // Python: File "/path/to/file.py", line 123
  const pyRegex = /File\s+"([^"]+\.py)"/g;
  while ((match = pyRegex.exec(stacktrace)) !== null) {
    let file = match[1];
    const srcIdx = file.indexOf('src/');
    if (srcIdx > 0) file = file.slice(srcIdx);
    files.add(file);
  }

  // Ruby: /path/to/file.rb:123
  const rubyRegex = /\b((?:app|lib)\/[\w/.-]+\.rb)/g;
  while ((match = rubyRegex.exec(stacktrace)) !== null) {
    files.add(match[1]);
  }

  return Array.from(files);
}

// ---------------------------------------------------------------------------
// Fingerprint Dedup
// ---------------------------------------------------------------------------

const FINGERPRINT_PATTERN = /<!-- agent0-error-id: (.+?) -->/;

interface GHSearchItem {
  number: number;
  state: string;
  body: string;
  labels: Array<{ name: string }>;
  createdAt?: string;
}

function findByFingerprint(
  fingerprint: string,
  items: GHSearchItem[],
): GHSearchItem | undefined {
  return items.find((item) => {
    const match = item.body?.match(FINGERPRINT_PATTERN);
    return match && match[1] === fingerprint;
  });
}

// ---------------------------------------------------------------------------
// File Overlap Check
// ---------------------------------------------------------------------------

function getOpenAgent0PRs(cwd?: string): PRWithFiles[] {
  const prs = ghJson(
    'pr list --label agent0-error --state open --json number,files',
    cwd,
  ) as Array<{ number: number; files: Array<{ path: string }> }>;

  return prs.map((pr) => ({
    number: pr.number,
    files: (pr.files || []).map((f) => ({ filename: f.path })),
  }));
}

export function hasFileOverlap(
  error: DatadogError,
  openPRs: PRWithFiles[],
): PRWithFiles | null {
  const stackFiles = extractFilesFromStacktrace(error.stackTrace);
  if (stackFiles.length === 0) return null;

  for (const pr of openPRs) {
    const overlap = pr.files.some((f) =>
      stackFiles.some(
        (sf) => f.filename === sf || f.filename.endsWith(sf) || sf.endsWith(f.filename),
      ),
    );
    if (overlap) return pr;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main Dedup Functions
// ---------------------------------------------------------------------------

export async function deduplicateError(
  error: DatadogError,
  config: ActionConfig,
  openPRs?: PRWithFiles[],
): Promise<DeduplicationResult> {
  // 1. Check PRs by fingerprint
  const prs = ghJson(
    `pr list --label agent0-error --state open --json number,body,state,labels,createdAt --limit 100`,
    config.repoPath,
  ) as GHSearchItem[];

  const existingPr = findByFingerprint(error.fingerprint, prs);
  if (existingPr) {
    return {
      isDuplicate: true,
      existingPrNumber: existingPr.number,
      reason: 'fingerprint_match',
    };
  }

  // 2. Check Linear tickets by fingerprint
  //    If this throws, let it propagate — a broken Linear API means we can't
  //    safely deduplicate and the GHA run should fail, not silently proceed.
  const existingTicket = await searchTicketByFingerprint(
    error.fingerprint,
    config.linearTeamKey,
  );
  if (existingTicket) {
    return {
      isDuplicate: true,
      reason: 'fingerprint_match',
    };
  }

  // 3. Check file overlap with open PRs
  const prsWithFiles = openPRs || getOpenAgent0PRs(config.repoPath);
  const overlapping = hasFileOverlap(error, prsWithFiles);
  if (overlapping) {
    // Post a comment on the existing PR linking the related error
    ghExec(
      `pr comment ${overlapping.number} --body "Related Datadog error detected: **${error.title}** (fingerprint: \`${error.fingerprint}\`). Skipping separate investigation -- this PR likely addresses both."`,
      config.repoPath,
    );
    return {
      isDuplicate: true,
      existingPrNumber: overlapping.number,
      reason: 'file_overlap',
      overlappingPr: overlapping,
    };
  }

  return { isDuplicate: false };
}

export interface DuplicateInfo {
  title: string;
  fingerprint: string;
  existingPr?: number;
  reason?: string;
}

export interface DeduplicateResult {
  /** Errors that survived deduplication */
  unique: DatadogError[];
  /** Errors that were identified as duplicates */
  duplicates: DuplicateInfo[];
}

export async function deduplicateErrors(
  errors: DatadogError[],
  config: ActionConfig,
): Promise<DeduplicateResult> {
  // Fetch open PRs once for file overlap checks
  const openPRs = getOpenAgent0PRs(config.repoPath);
  const unique: DatadogError[] = [];
  const duplicates: DuplicateInfo[] = [];

  for (const error of errors) {
    const dedup = await deduplicateError(error, config, openPRs);
    if (dedup.isDuplicate) {
      const target = dedup.existingPrNumber
        ? `PR #${dedup.existingPrNumber}`
        : `existing Linear ticket`;
      log.info(
        `Skipping "${error.title.slice(0, 60)}" (${error.fingerprint}): duplicate of ${target} (${dedup.reason})`,
      );
      duplicates.push({
        title: error.title.slice(0, 100),
        fingerprint: error.fingerprint,
        existingPr: dedup.existingPrNumber,
        reason: dedup.reason,
      });
    } else {
      unique.push(error);
    }
  }

  return { unique, duplicates };
}

// ---------------------------------------------------------------------------
// Review Round Counting
// ---------------------------------------------------------------------------

const COST_TRACKER_ANCHOR = '<!-- agent0-cost-tracker -->';

export function countReviewRounds(prNumber: number, cwd?: string): number {
  const comments = ghJson(
    `api repos/{owner}/{repo}/issues/${prNumber}/comments`,
    cwd,
  ) as Array<{ body: string }>;

  const costComment = comments.find((c) => c.body?.includes(COST_TRACKER_ANCHOR));
  if (!costComment) return 0;

  // Count rows in the cost table that are "Review revision" entries
  const revisionMatches = costComment.body.match(/Review revision/g);
  return revisionMatches ? revisionMatches.length : 0;
}
