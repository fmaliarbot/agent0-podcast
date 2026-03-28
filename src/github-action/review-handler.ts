/**
 * Review Handler
 *
 * Handles the pull_request_review trigger path:
 * 1. Validates the PR has agent0-error label
 * 2. Fetches review comments
 * 3. Extracts session ID from anchor comment
 * 4. Enforces max_review_rounds
 * 5. Resumes Claude session (or starts fresh if anchor missing)
 * 6. Updates cost comment
 */

import { execSync } from 'child_process';
import { ActionConfig, CostEntry, ReviewComment } from './types';
import { respondToReview } from './investigator';
import { postOrUpdateCostComment } from './cost-tracker';
import { countReviewRounds } from './deduplicator';

// ---------------------------------------------------------------------------
// GitHub API Helpers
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

function ghExec(args: string, cwd?: string): void {
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- gh CLI with hardcoded commands, runs only in GHA runner
    execSync(`gh ${args}`, {
      encoding: 'utf-8',
      cwd,
      env: { ...process.env, GH_PAGER: '' },
      timeout: 30_000,
    });
  } catch (err) {
    console.error(`gh command failed: gh ${args}`, err);
  }
}

// ---------------------------------------------------------------------------
// PR Label Check
// ---------------------------------------------------------------------------

function hasAgent0Label(prNumber: number, cwd?: string): boolean {
  const pr = ghJson(
    `pr view ${prNumber} --json labels`,
    cwd,
  ) as { labels: Array<{ name: string }> };
  return pr.labels?.some((l) => l.name === 'agent0-error') ?? false;
}

// ---------------------------------------------------------------------------
// Review Comment Fetching
// ---------------------------------------------------------------------------

interface GHReview {
  id: number;
  user: { login: string };
  body: string;
  state: string;
  submitted_at: string;
}

interface GHReviewComment {
  id: number;
  user: { login: string };
  body: string;
  path: string;
  line: number | null;
  created_at: string;
  diff_hunk: string;
}

/**
 * Resolve the login of the user authenticated via GH_TOKEN (the agent's PAT).
 * Used to filter out the agent's own review comments and prevent self-loops.
 */
function resolveAgentLogin(cwd?: string): string | null {
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- gh CLI with hardcoded command, runs only in GHA runner
    const login = execSync('gh api user --jq .login', {
      encoding: 'utf-8',
      cwd,
      timeout: 10_000,
      env: { ...process.env, GH_PAGER: '' },
    }).trim();
    return login || null;
  } catch {
    return null;
  }
}

function fetchReviewComments(prNumber: number, cwd?: string): ReviewComment[] {
  // Resolve the agent's own login so we can filter out self-comments
  const agentLogin = resolveAgentLogin(cwd);

  const isAgentUser = (login: string) =>
    login === 'github-actions[bot]' ||
    (agentLogin ? login.toLowerCase() === agentLogin.toLowerCase() : false);

  // Fetch top-level reviews
  const reviews = ghJson(
    `api repos/{owner}/{repo}/pulls/${prNumber}/reviews`,
    cwd,
  ) as GHReview[];

  // Fetch inline review comments
  const inlineComments = ghJson(
    `api repos/{owner}/{repo}/pulls/${prNumber}/comments`,
    cwd,
  ) as GHReviewComment[];

  const comments: ReviewComment[] = [];

  // Add top-level review bodies (non-empty, non-approval, not from agent)
  for (const review of reviews) {
    if (
      review.body?.trim() &&
      !isAgentUser(review.user.login) &&
      review.state !== 'APPROVED'
    ) {
      comments.push({
        id: review.id,
        user: review.user,
        body: review.body,
        created_at: review.submitted_at,
      });
    }
  }

  // Add inline comments (not from agent)
  for (const comment of inlineComments) {
    if (!isAgentUser(comment.user.login)) {
      comments.push({
        id: comment.id,
        user: comment.user,
        body: comment.body,
        path: comment.path,
        line: comment.line ?? undefined,
        created_at: comment.created_at,
        diff_hunk: comment.diff_hunk,
      });
    }
  }

  return comments;
}

// ---------------------------------------------------------------------------
// Main Handler
// ---------------------------------------------------------------------------

export async function handleReviewResponse(config: ActionConfig): Promise<CostEntry | null> {
  const prNumber = config.prNumber;
  if (!prNumber) {
    console.error('No PR number provided for review handler');
    return null;
  }

  // 1. Check PR is open and has agent0 label
  const prState = ghJson(
    `pr view ${prNumber} --json state,labels`,
    config.repoPath,
  ) as { state: string; labels: Array<{ name: string }> };

  if (prState.state === 'CLOSED' || prState.state === 'MERGED') {
    console.log(`PR #${prNumber} is ${prState.state.toLowerCase()}, skipping review response`);
    return null;
  }

  if (!prState.labels?.some((l) => l.name === 'agent0-error')) {
    console.log(`PR #${prNumber} does not have agent0-error label, skipping`);
    return null;
  }

  // 2. Fetch review comments
  const comments = fetchReviewComments(prNumber, config.repoPath);
  if (comments.length === 0) {
    console.log(`No actionable review comments on PR #${prNumber}`);
    return null;
  }

  // 3. Check review round limit
  const reviewRound = countReviewRounds(prNumber, config.repoPath);
  if (reviewRound >= config.maxReviewRounds) {
    console.log(
      `PR #${prNumber} has reached max review rounds (${reviewRound}/${config.maxReviewRounds})`,
    );
    ghExec(
      `pr comment ${prNumber} --body "Max review rounds reached (${config.maxReviewRounds}). This PR needs human intervention to proceed."`,
      config.repoPath,
    );
    return null;
  }

  // 4. Run Claude (always fresh session — GHA runners are ephemeral)
  console.log(
    `Responding to review on PR #${prNumber} (round ${reviewRound + 1}/${config.maxReviewRounds})`,
  );

  const costEntry = await respondToReview(comments, prNumber, config);

  // 6. Update cost comment
  postOrUpdateCostComment(prNumber, costEntry, config.repoPath);

  return costEntry;
}
