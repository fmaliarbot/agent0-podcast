/**
 * Learnings Extractor
 *
 * Extracts actionable learnings from merged agent0 PRs:
 * 1. Fetch review comments from the merged PR
 * 2. Filter for actionable feedback (human, non-trivial, acted upon)
 * 3. Distill each into a one-liner pattern via Anthropic API (haiku)
 * 4. Merge + deduplicate against existing learnings in one batch call
 * 5. Commit updated .agent0-fixer-learnings.md to default branch
 */

import { execSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ActionConfig, LearningsResult } from './types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const LEARNINGS_FILE = '.agent0-fixer-learnings.md';
const HAIKU_MODEL = 'claude-3-5-haiku-latest';

// ---------------------------------------------------------------------------
// Types for GitHub API responses
// ---------------------------------------------------------------------------

interface GHReviewComment {
  id: number;
  user: { login: string };
  body: string;
  path?: string;
  line?: number | null;
  created_at: string;
  diff_hunk?: string;
}

interface GHCommit {
  sha: string;
  commit: {
    author: {
      date: string;
    };
    message: string;
  };
}

// ---------------------------------------------------------------------------
// Shell Helpers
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

// ---------------------------------------------------------------------------
// Actionability Filter
// ---------------------------------------------------------------------------

const APPROVAL_PATTERN = /^(lgtm|approved|looks good|ship it|👍|✅|🚀|💯)\s*$/i;
const BOT_LOGINS = [
  'github-actions[bot]',
  'dependabot[bot]',
  'renovate[bot]',
  'greptile[bot]',
];

export function isActionable(
  comment: GHReviewComment,
  commits: GHCommit[],
): boolean {
  // Skip bot comments
  if (BOT_LOGINS.some((bot) => comment.user.login === bot)) {
    return false;
  }

  // Skip bare approvals
  if (APPROVAL_PATTERN.test(comment.body.trim())) {
    return false;
  }

  // Skip very short comments that are unlikely to be actionable
  if (comment.body.trim().length < 10) {
    return false;
  }

  // Must have at least one commit after the comment (indicates the agent acted on it)
  const commentTime = new Date(comment.created_at).getTime();
  const hasFollowupCommit = commits.some(
    (c) => new Date(c.commit.author.date).getTime() > commentTime,
  );

  return hasFollowupCommit;
}

// ---------------------------------------------------------------------------
// Anthropic API Client
// ---------------------------------------------------------------------------

interface AnthropicMessage {
  content: Array<{ type: string; text: string }>;
}

async function callHaiku(
  apiKey: string,
  prompt: string,
  maxTokens: number = 200,
): Promise<string> {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: HAIKU_MODEL,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  if (!response.ok) {
    throw new Error(`Anthropic API error: ${response.status} ${await response.text()}`);
  }

  const data = (await response.json()) as AnthropicMessage;
  return data.content[0]?.text?.trim() || '';
}

// ---------------------------------------------------------------------------
// Step 1: Fetch Review Data
// ---------------------------------------------------------------------------

function fetchReviewData(prNumber: number, cwd?: string) {
  const comments = ghJson(
    `api repos/{owner}/{repo}/pulls/${prNumber}/comments`,
    cwd,
  ) as GHReviewComment[];

  // Also fetch top-level review bodies
  const reviews = ghJson(
    `api repos/{owner}/{repo}/pulls/${prNumber}/reviews`,
    cwd,
  ) as Array<{
    id: number;
    user: { login: string };
    body: string;
    state: string;
    submitted_at: string;
  }>;

  // Convert top-level reviews to comment format
  const reviewComments: GHReviewComment[] = reviews
    .filter((r) => r.body?.trim() && r.state !== 'APPROVED')
    .map((r) => ({
      id: r.id,
      user: r.user,
      body: r.body,
      created_at: r.submitted_at,
    }));

  const commits = ghJson(
    `api repos/{owner}/{repo}/pulls/${prNumber}/commits`,
    cwd,
  ) as GHCommit[];

  return {
    comments: [...comments, ...reviewComments],
    commits,
  };
}

// ---------------------------------------------------------------------------
// Step 3: Distill into Learnings
// ---------------------------------------------------------------------------

async function distillLearning(
  comment: GHReviewComment,
  prNumber: number,
  apiKey: string,
): Promise<string | null> {
  const prompt = `A reviewer left this comment on a PR that fixes a production error.

${comment.path ? `File: ${comment.path}` : ''}
${comment.line ? `Line: ${comment.line}` : ''}
Review comment: ${comment.body}
${comment.diff_hunk ? `Code before (from diff): ${comment.diff_hunk}` : ''}

Distill this into a single, actionable coding pattern that would prevent this review feedback in the future. Write it as a bullet point starting with "- ".
Include the language/framework if relevant. Be specific and concise (1 sentence max).

If the comment is trivial (typo, formatting, style nit) or not generalizable, respond with exactly "SKIP".`;

  const result = await callHaiku(apiKey, prompt);

  if (result === 'SKIP' || !result.startsWith('- ')) {
    return null;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Step 4: Merge + Deduplicate
// ---------------------------------------------------------------------------

async function mergeAndDedupe(
  existingContent: string,
  newLearnings: string[],
  prNumber: number,
  apiKey: string,
): Promise<string> {
  // Preserve ## category headers alongside bullet points
  const existing = existingContent
    .split('\n')
    .filter((line) => line.startsWith('- ') || line.startsWith('## '))
    .join('\n');

  const prompt = `You manage a learned-patterns file for an error-fixing agent.

EXISTING PATTERNS:
${existing || '(none yet)'}

NEW CANDIDATES from PR #${prNumber}:
${newLearnings.join('\n')}

Return the COMPLETE updated pattern list (existing + new), applying these rules:
- PRESERVE the ## category headers. Place each pattern under the appropriate category.
- If a new pattern doesn't fit any existing category, place it under ## Uncategorized.
- Drop new patterns that are already covered by an existing one
- When two patterns overlap, keep the more specific/detailed version
- Do NOT include PR numbers, author names, or IDs in the output -- just the pattern
- One pattern per line, starting with "- "
- Return the full categorized list (headers + bullets), nothing else
- If no new patterns add value, return the existing list unchanged`;

  return callHaiku(apiKey, prompt, 2000);
}

// ---------------------------------------------------------------------------
// Main Entry Point
// ---------------------------------------------------------------------------

export async function extractLearnings(config: ActionConfig): Promise<LearningsResult> {
  const prNumber = config.prNumber;
  if (!prNumber) {
    console.log('No PR number provided for learnings extraction');
    return { newLearningsCount: 0, totalLearningsCount: 0, committed: false, costUsd: 0 };
  }

  // Check if PR was actually merged
  if (!config.prMerged) {
    console.log(`PR #${prNumber} was not merged, skipping learnings extraction`);
    return { newLearningsCount: 0, totalLearningsCount: 0, committed: false, costUsd: 0 };
  }

  // Step 1: Fetch review data
  const { comments, commits } = fetchReviewData(prNumber, config.repoPath);

  // Step 2: Filter actionable comments
  const actionable = comments.filter((c) => isActionable(c, commits));

  if (actionable.length === 0) {
    console.log(`No actionable review comments on PR #${prNumber}`);
    return { newLearningsCount: 0, totalLearningsCount: 0, committed: false, costUsd: 0 };
  }

  console.log(`Found ${actionable.length} actionable comments on PR #${prNumber}`);

  // Step 3: Distill each into a learning
  const newLearnings: string[] = [];
  for (const comment of actionable) {
    try {
      const learning = await distillLearning(comment, prNumber, config.anthropicApiKey);
      if (learning) {
        newLearnings.push(learning);
      }
    } catch (err) {
      console.warn(`Failed to distill learning from comment ${comment.id}:`, err);
    }
  }

  if (newLearnings.length === 0) {
    console.log('All comments were filtered as non-generalizable');
    return { newLearningsCount: 0, totalLearningsCount: 0, committed: false, costUsd: 0 };
  }

  // Step 4: Merge + deduplicate
  const learningsPath = join(config.repoPath, LEARNINGS_FILE);
  const existingContent = existsSync(learningsPath)
    ? readFileSync(learningsPath, 'utf-8')
    : '';

  const mergedLearnings = await mergeAndDedupe(
    existingContent,
    newLearnings,
    prNumber,
    config.anthropicApiKey,
  );

  const totalCount = mergedLearnings.split('\n').filter((l) => l.startsWith('- ')).length;

  // Step 5: Write and commit
  const header = `# Agent0 Fixer Learnings\n<!-- Auto-generated from approved PR review feedback. Last updated from PR #${prNumber} -->\n\n`;
  const newFileContent = header + mergedLearnings + '\n';

  try {
    writeFileSync(learningsPath, newFileContent);

    // Get default branch
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- static git command, no user input
    const defaultBranch = execSync('git symbolic-ref refs/remotes/origin/HEAD', {
      encoding: 'utf-8',
      cwd: config.repoPath,
    })
      .trim()
      .replace('refs/remotes/origin/', '');

    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- defaultBranch from git internals, prNumber is integer from GHA context
    execSync(
      [
        `git checkout ${defaultBranch}`,
        `git add ${LEARNINGS_FILE}`,
        `git commit -m "docs(agent0): add fixer learnings from PR #${prNumber}"`,
        `git push origin ${defaultBranch}`,
      ].join(' && '),
      { encoding: 'utf-8', cwd: config.repoPath, timeout: 30_000 },
    );

    console.log(
      `Committed ${newLearnings.length} new learnings (${totalCount} total) from PR #${prNumber}`,
    );
    return {
      newLearningsCount: newLearnings.length,
      totalLearningsCount: totalCount,
      committed: true,
      costUsd: 0, // Haiku calls are negligible
    };
  } catch (err) {
    console.warn('Failed to commit learnings:', err);
    return {
      newLearningsCount: newLearnings.length,
      totalLearningsCount: totalCount,
      committed: false,
      costUsd: 0,
    };
  }
}
