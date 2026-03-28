/**
 * Claude Agent SDK Orchestrator
 *
 * Two invocation modes:
 *   Mode A: New error investigation (full system prompt, fresh session)
 *   Mode B: Review response (fresh session with review context)
 *
 * Uses the Claude Agent SDK for programmatic access to cost/token data.
 * All sessions are fresh — GHA runners are ephemeral, so session resume is not possible.
 *
 * Outcome detection uses a layered approach (most reliable first):
 *   1. SDK result subtype — catches max_turns, budget exceeded, execution errors
 *   2. GitHub ground truth — `gh pr list` to check if a PR actually exists
 *   3. Text output parsing — regex for PR URLs in Claude's output
 *   4. Branch existence — `git branch` to detect pushed work, with PR recovery
 *   5. Investigation findings — text heuristics (suppressed by code-change signals)
 */

import { execFileSync, execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ActionConfig, CostEntry, DatadogError, InvestigationResult, ModelUsage, ReviewComment } from './types';
import { buildInvestigationPrompt, buildReviewResponsePrompt, buildSystemPromptAppendix } from './prompts';
import { log } from './logger';

// ---------------------------------------------------------------------------
// Input sanitization
// ---------------------------------------------------------------------------

/** Linear ticket IDs are alphanumeric + dash (e.g. "ROB-4", "PROJ-123") */
const SAFE_TICKET_ID = /^[a-zA-Z0-9-]+$/;

/**
 * Sanitize a Linear ticket ID to ensure it only contains safe characters.
 * Throws if the input contains unexpected characters that could be used
 * for shell injection.
 */
export function sanitizeTicketId(ticketId: string): string {
  if (!SAFE_TICKET_ID.test(ticketId)) {
    throw new Error(`[Investigator] Invalid ticket ID format: "${ticketId}" — expected alphanumeric + dash only`);
  }
  return ticketId;
}

// ---------------------------------------------------------------------------
// Session logging — write fullOutput to file for GHA artifact upload
// ---------------------------------------------------------------------------

/**
 * Write the full session output to a log file inside .agent0/logs/.
 * GHA uploads this directory as an artifact, so the output is preserved
 * even if the investigation outcome is ambiguous.
 */
function writeSessionLog(
  linearTicketId: string,
  fullOutput: string,
  diagnostics: Record<string, unknown>,
  config: ActionConfig,
): string | null {
  try {
    // .agent0/ is checked out in the GHA workspace (same level as the repo)
    const logsDir = path.join(config.repoPath, '..', '.agent0', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logFile = path.join(logsDir, `${linearTicketId}-${timestamp}.log`);

    const header = [
      `=== Agent0 Investigation Log ===`,
      `Ticket:    ${linearTicketId}`,
      `Timestamp: ${new Date().toISOString()}`,
      `Output:    ${fullOutput.length} chars`,
      ...Object.entries(diagnostics).map(([k, v]) => `${k.padEnd(11)}${v}`),
      `${'='.repeat(60)}`,
      ``,
    ].join('\n');

    fs.writeFileSync(logFile, header + fullOutput, 'utf-8');
    console.log(`[Investigator] Session log written to ${logFile}`);
    return logFile;
  } catch (err) {
    console.warn(`[Investigator] Failed to write session log:`, err instanceof Error ? err.message : err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tool error detection — flag gh CLI and git errors in tool results
// ---------------------------------------------------------------------------

/** Patterns that indicate a gh/git CLI error in tool output */
const TOOL_ERROR_PATTERNS = [
  { pattern: /GraphQL: (.+)/g, label: 'GitHub GraphQL error' },
  { pattern: /error creating pull request: (.+)/gi, label: 'PR creation error' },
  { pattern: /Resource not accessible by (?:personal access token|integration)/gi, label: 'Token permission error' },
  { pattern: /HTTP (\d{3}): (.+)/g, label: 'HTTP error' },
  { pattern: /gh: (.+)/g, label: 'gh CLI error' },
  { pattern: /fatal: (.+)/g, label: 'git fatal error' },
  { pattern: /Permission denied/gi, label: 'Permission denied' },
];

/**
 * Scan tool result content for known error patterns and log them.
 * Returns an array of detected errors for diagnostics.
 */
export function detectToolErrors(toolContent: string): string[] {
  const errors: string[] = [];
  for (const { pattern, label } of TOOL_ERROR_PATTERNS) {
    // Reset lastIndex for global regexes
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(toolContent)) !== null) {
      const detail = match[1] || match[0];
      errors.push(`${label}: ${detail.slice(0, 200)}`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// PR URL extraction from Claude output (Layer 3: text parsing fallback)
// ---------------------------------------------------------------------------

const PR_URL_PATTERN = /PR:\s*(https:\/\/github\.com\/[^\s]+\/pull\/(\d+))/;
const PR_URL_FALLBACK = /https:\/\/github\.com\/[^\s]+\/pull\/(\d+)/;

export function extractPrUrl(output: string): { url: string; number: number } | null {
  // Try the "PR: <url>" pattern first (more specific)
  const prefixed = output.match(PR_URL_PATTERN);
  if (prefixed) {
    return { url: prefixed[1], number: parseInt(prefixed[2], 10) };
  }

  // Fall back to any bare GitHub PR URL
  const bare = output.match(PR_URL_FALLBACK);
  if (bare) {
    return { url: bare[0], number: parseInt(bare[1], 10) };
  }

  return null;
}

// ---------------------------------------------------------------------------
// GitHub state verification (Layer 2: ground truth)
// ---------------------------------------------------------------------------

interface GitHubPR {
  number: number;
  url: string;
  headRefName: string;
  state: string;
}

/**
 * Check GitHub for PRs created on branches matching the expected pattern.
 * This is the ground truth — if a PR exists, Claude created it regardless
 * of whether the URL appeared in its text output.
 */
export function verifyPRCreated(
  linearTicketId: string,
  config: ActionConfig,
): GitHubPR | null {
  // The branch convention is: agent0/{ticket-id}-{description}
  // e.g. agent0/rob-4-fix-loyalty-401
  const safeId = sanitizeTicketId(linearTicketId);
  const branchPrefix = `agent0/${safeId.toLowerCase()}`;

  const execOpts = {
    encoding: 'utf-8' as const,
    cwd: config.repoPath,
    env: { ...process.env, GH_TOKEN: config.githubToken, GH_PAGER: '' },
    timeout: 15_000,
  };

  try {
    const result = execFileSync(
      'gh',
      ['pr', 'list', '--state', 'open', '--json', 'number,url,headRefName,state', '--search', `head:${branchPrefix}`, '--limit', '5'],
      execOpts,
    ).toString().trim();

    if (!result || result === '[]') {
      // Fallback: also check recently created PRs by exact branch name
      // gh search doesn't support glob on head:, so try exact --head match
      const fallback = execFileSync(
        'gh',
        ['pr', 'list', '--state', 'open', '--json', 'number,url,headRefName,state', '--head', branchPrefix, '--limit', '1'],
        execOpts,
      ).toString().trim();

      if (!fallback || fallback === '[]') return null;

      const prs: GitHubPR[] = JSON.parse(fallback);
      if (prs.length > 0) return prs[0];
      return null;
    }

    const prs: GitHubPR[] = JSON.parse(result);

    // Filter to PRs whose branch starts with the expected prefix
    const matching = prs.filter((pr) =>
      pr.headRefName.toLowerCase().startsWith(branchPrefix),
    );

    if (matching.length > 0) {
      return matching[0];
    }

    return null;
  } catch (err) {
    console.warn(`[Investigator] GitHub PR verification failed:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Check if Claude created a git branch matching the expected pattern,
 * even if it didn't get as far as creating a PR.
 */
export function verifyBranchCreated(
  linearTicketId: string,
  config: ActionConfig,
): string | null {
  const safeId = sanitizeTicketId(linearTicketId);
  const branchPrefix = `agent0/${safeId.toLowerCase()}`;

  try {
    // Check local branches first
    const local = execFileSync(
      'git',
      ['branch', '--list', `${branchPrefix}*`],
      {
        encoding: 'utf-8',
        cwd: config.repoPath,
        timeout: 5_000,
      },
    ).toString().trim();

    if (local) {
      const branches = local.split('\n').map((b) => b.trim().replace(/^\*\s*/, ''));
      if (branches[0]) return branches[0];
    }

    // Fallback: check remote branches (Claude pushes to origin)
    const remote = execFileSync(
      'git',
      ['branch', '-r', '--list', `origin/${branchPrefix}*`],
      {
        encoding: 'utf-8',
        cwd: config.repoPath,
        timeout: 5_000,
      },
    ).toString().trim();

    if (remote) {
      // Strip "origin/" prefix to return the branch name
      const branches = remote.split('\n').map((b) => b.trim().replace(/^origin\//, ''));
      if (branches[0]) return branches[0];
    }

    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// PR creation recovery (when branch exists but PR was not created)
// ---------------------------------------------------------------------------

interface RecoveryPR {
  number: number;
  url: string;
}

/**
 * Attempt to create a PR for a branch that Claude pushed but couldn't
 * open a PR for (e.g. transient gh auth failure). Uses the fullOutput
 * from the session to build a PR body.
 */
export function attemptPRCreation(
  branchName: string,
  errorTitle: string,
  linearTicketId: string,
  fullOutput: string,
  config: ActionConfig,
): RecoveryPR | null {
  try {
    // Build a simple PR body from available info
    const prTitle = `fix: ${errorTitle.slice(0, 80)}`;
    const prBody = [
      `<!-- agent0-error-id: recovery -->`,
      `## Auto-recovery PR`,
      ``,
      `Claude investigated this error and pushed branch \`${branchName}\` but failed to create a PR.`,
      `This PR was created automatically by the outcome detection recovery mechanism.`,
      ``,
      `**Linear ticket**: ${linearTicketId}`,
      `**Error**: ${errorTitle}`,
    ].join('\n');

    const result = execFileSync(
      'gh',
      [
        'pr', 'create',
        '--title', prTitle,
        '--body', prBody,
        '--head', branchName,
        '--base', 'main',
      ],
      {
        encoding: 'utf-8',
        cwd: config.repoPath,
        env: { ...process.env, GH_TOKEN: config.githubToken, GH_PAGER: '' },
        timeout: 30_000,
      },
    ).toString().trim();

    // gh pr create outputs the PR URL on success
    const urlMatch = result.match(/https:\/\/github\.com\/[^\s]+\/pull\/(\d+)/);
    if (urlMatch) {
      const prNumber = parseInt(urlMatch[1], 10);
      console.log(`[Investigator] Recovery: created PR #${prNumber} from branch "${branchName}"`);
      return { number: prNumber, url: urlMatch[0] };
    }

    console.warn(`[Investigator] Recovery: gh pr create succeeded but could not parse URL from: ${result}`);
    return null;
  } catch (err) {
    console.warn(`[Investigator] Recovery: PR creation failed:`, err instanceof Error ? err.message : err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Cost Extraction from SDK result
// ---------------------------------------------------------------------------

/** SDK result subtypes — indicates how the session ended */
type SDKResultSubtype =
  | 'success'
  | 'error_max_turns'
  | 'error_during_execution'
  | 'error_max_budget_usd'
  | 'error_max_structured_output_retries';

interface SDKResultMessage {
  type: 'result';
  subtype?: SDKResultSubtype;
  is_error?: boolean;
  total_cost_usd?: number;
  usage?: { input_tokens: number; output_tokens: number };
  num_turns?: number;
  session_id?: string;
  modelUsage?: Record<string, { inputTokens: number; outputTokens: number }>;
  result?: string;
  errors?: string[];
  permission_denials?: Array<{ tool_name: string; tool_use_id: string }>;
}

function extractCostEntry(
  result: SDKResultMessage,
  action: CostEntry['action'],
  durationMs: number,
): CostEntry {
  const modelUsage: Record<string, ModelUsage> = {};

  if (result.modelUsage) {
    for (const [model, usage] of Object.entries(result.modelUsage)) {
      modelUsage[model] = {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costUsd: 0, // SDK doesn't break down cost per model
      };
    }
  }

  return {
    timestamp: new Date().toISOString(),
    action,
    costUsd: result.total_cost_usd || 0,
    inputTokens: result.usage?.input_tokens || 0,
    outputTokens: result.usage?.output_tokens || 0,
    turns: result.num_turns || 0,
    modelUsage,
    durationMs,
  };
}

// ---------------------------------------------------------------------------
// Mode A: New Error Investigation
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type QueryFunction = (args: { prompt: string; options: Record<string, unknown> }) => AsyncIterable<any>;

async function loadClaudeSDK(): Promise<{ query: QueryFunction }> {
  try {
    // Dynamic require to avoid build-time dependency on @anthropic-ai/claude-agent-sdk
    // This package is only available on the GHA runner where it's installed
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('@anthropic-ai/claude-agent-sdk');
  } catch {
    throw new Error(
      '@anthropic-ai/claude-agent-sdk is not installed. Install with: npm install @anthropic-ai/claude-agent-sdk',
    );
  }
}

export async function investigateError(
  error: DatadogError,
  config: ActionConfig,
  linearTicketId: string,
): Promise<InvestigationResult> {
  const startTime = Date.now();

  const { query } = await loadClaudeSDK();

  const prompt = buildInvestigationPrompt(error, config, linearTicketId);
  const systemPromptAppendix = buildSystemPromptAppendix(error, config, linearTicketId);

  let resultMessage: SDKResultMessage | null = null;
  let fullOutput = '';
  const toolErrors: string[] = [];

  try {
    for await (const message of query({
      prompt,
      options: {
        model: config.claudeModel,
        maxTurns: 100,
        allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob'],
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        cwd: config.repoPath,
        systemPrompt: systemPromptAppendix,
        env: {
          ...process.env,
          GH_TOKEN: config.githubToken,
          ANTHROPIC_API_KEY: config.anthropicApiKey,
        },
      },
    })) {
      if (message.type === 'result') {
        resultMessage = message as unknown as SDKResultMessage;
        // Append result text to accumulated output (don't overwrite!)
        const resultText = (message as unknown as { result?: string }).result || '';
        if (resultText) {
          fullOutput += '\n' + resultText;
        }
      } else if (message.type === 'assistant') {
        // Accumulate assistant text blocks (Claude's prose and analysis)
        const content = (message as unknown as { content?: Array<{ type: string; text?: string }> }).content;
        if (content) {
          for (const block of content) {
            if (block.type === 'text' && block.text) {
              fullOutput += block.text + '\n';
            }
          }
        }
      } else if (message.type === 'user') {
        // Capture tool results (e.g. output of `gh pr create` in Bash tool)
        // Tool results come back as user messages with tool_result content blocks
        const content = (message as unknown as { content?: Array<{ type: string; content?: string | Array<{ type: string; text?: string }> }> }).content;
        if (content) {
          for (const block of content) {
            if (block.type === 'tool_result') {
              // Tool result content can be a string or array of text blocks
              const extractAndCheck = (text: string) => {
                fullOutput += text + '\n';
                // Detect gh/git CLI errors in tool output
                const errors = detectToolErrors(text);
                if (errors.length > 0) {
                  for (const err of errors) {
                    console.warn(`[Investigator] Tool error detected: ${err}`);
                    toolErrors.push(err);
                  }
                }
              };
              if (typeof block.content === 'string') {
                extractAndCheck(block.content);
              } else if (Array.isArray(block.content)) {
                for (const part of block.content) {
                  if (part.type === 'text' && part.text) {
                    extractAndCheck(part.text);
                  }
                }
              }
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('Claude Agent SDK error:', err);
    const durationMs = Date.now() - startTime;
    return {
      error,
      outcome: 'error',
      cost: {
        timestamp: new Date().toISOString(),
        action: 'initial_investigation',
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        turns: 0,
        modelUsage: {},
        durationMs,
      },
      summary: `Investigation failed with error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const durationMs = Date.now() - startTime;
  const cost = resultMessage
    ? extractCostEntry(resultMessage, 'initial_investigation', durationMs)
    : {
        timestamp: new Date().toISOString(),
        action: 'initial_investigation' as const,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        turns: 0,
        modelUsage: {},
        durationMs,
      };

  // ---------------------------------------------------------------------------
  // Always log session diagnostics (not just in debug mode)
  // ---------------------------------------------------------------------------
  const resultSubtype = resultMessage?.subtype || 'unknown';
  const isError = resultMessage?.is_error ?? false;
  const turns = resultMessage?.num_turns || 0;
  const permDenials = resultMessage?.permission_denials || [];

  log.setComponent('investigator');
  log.debug(`Session ended: subtype=${resultSubtype}, is_error=${isError}, turns=${turns}, output=${fullOutput.length} chars, toolErrors=${toolErrors.length}`);

  if (permDenials.length > 0) {
    console.warn(`[Investigator] ${permDenials.length} permission denial(s): ${permDenials.map((d) => d.tool_name).join(', ')}`);
  }

  if (resultMessage?.errors && resultMessage.errors.length > 0) {
    console.warn(`[Investigator] SDK errors: ${resultMessage.errors.join('; ')}`);
  }

  if (toolErrors.length > 0) {
    console.warn(`[Investigator] Tool errors detected during session:`);
    for (const te of toolErrors) {
      console.warn(`  - ${te}`);
    }
  }

  if (fullOutput.length > 0) {
    // Log the last 1500 chars to capture more context (up from 500)
    const tail = fullOutput.slice(-1500).trim();
    console.log(`[Investigator] Output tail (last 1500 chars):\n---\n${tail}\n---`);
  } else {
    console.warn(`[Investigator] WARNING: fullOutput is empty — SDK may not be streaming text correctly`);
  }

  // Write full session output to log file for GHA artifact upload
  writeSessionLog(linearTicketId, fullOutput, {
    subtype: resultSubtype,
    is_error: isError,
    turns,
    cost_usd: cost.costUsd,
    session_id: resultMessage?.session_id || 'unknown',
    tool_errors: toolErrors.length > 0 ? toolErrors.join('; ') : 'none',
  }, config);

  // =========================================================================
  // LAYER 1: Check SDK result subtype for hard errors
  // =========================================================================
  if (resultSubtype === 'error_max_turns') {
    console.warn(`[Investigator] Session hit max turns (${turns}) — agent ran out of turns`);
    // Still check GitHub — agent may have created a PR before hitting the limit
  } else if (resultSubtype === 'error_max_budget_usd') {
    console.warn(`[Investigator] Session exceeded budget — agent ran out of budget`);
  } else if (resultSubtype === 'error_during_execution') {
    console.error(`[Investigator] Session had execution error: ${resultMessage?.errors?.join('; ') || 'unknown'}`);
    // Don't immediately return error — check if partial work was done
  }

  // =========================================================================
  // LAYER 2: Check actual GitHub state (ground truth)
  // If Claude created a PR, it exists in GitHub regardless of text output.
  // =========================================================================
  console.log(`[Investigator] Verifying GitHub state for ticket ${linearTicketId}...`);

  const ghPR = verifyPRCreated(linearTicketId, config);
  // Also check text for PR URL as fallback (Layer 3 merged)
  const textPR = extractPrUrl(fullOutput);

  const detectedPR = ghPR || textPR;
  if (detectedPR) {
    const prSource = ghPR ? 'Ground truth' : 'Text parsing';
    console.log(`[Investigator] ${prSource}: PR #${detectedPR.number} found` +
      (ghPR ? ` on branch ${ghPR.headRefName}` : ` (${detectedPR.url})`));

    // =====================================================================
    // INVESTIGATION COMPLETENESS GATE
    // Validate that the agent actually completed the mandatory investigation
    // steps BEFORE accepting the PR. If steps were skipped, close the PR.
    // =====================================================================
    const validation = validateInvestigationCompleteness(fullOutput);
    if (!validation.complete) {
      const missingList = validation.missingMarkers
        .map((m) => `  - Step ${m.step}: ${m.marker} (${m.label})`)
        .join('\n');
      console.warn(
        `[Investigator] INVESTIGATION INCOMPLETE — PR #${detectedPR.number} created but ` +
        `${validation.missingMarkers.length} required investigation steps were skipped:\n${missingList}`,
      );
      console.log(
        `[Investigator] Present markers: ${validation.presentMarkers.join(', ') || 'none'}`,
      );

      // Close the PR — the fix was made without proper analysis
      try {
        execFileSync(
          'gh',
          ['pr', 'close', String(detectedPR.number), '--comment',
            `Closing: the automated investigation skipped ${validation.missingMarkers.length} mandatory analysis step(s) ` +
            `before writing code. Missing: ${validation.missingMarkers.map((m) => m.marker).join(', ')}. ` +
            `The error will be re-investigated on the next run with complete analysis.`,
          ],
          {
            encoding: 'utf-8',
            cwd: config.repoPath,
            env: { ...process.env, GH_TOKEN: config.githubToken, GH_PAGER: '' },
            timeout: 15_000,
          },
        );
        console.log(`[Investigator] Closed PR #${detectedPR.number} due to incomplete investigation`);
      } catch (closeErr) {
        console.warn(`[Investigator] Failed to close PR #${detectedPR.number}:`,
          closeErr instanceof Error ? closeErr.message : closeErr);
      }

      return {
        error,
        outcome: 'ticket_created',
        sessionId: resultMessage?.session_id,
        cost,
        summary: `PR #${detectedPR.number} was closed because the agent skipped mandatory investigation steps ` +
          `(${validation.missingMarkers.map((m) => m.marker).join(', ')}). ` +
          `The error will be re-investigated on the next scheduled run.`,
        fullOutput,
      };
    }

    const criticalCount = CRITICAL_MARKERS.length;
    const totalPresent = validation.presentMarkers.length;
    console.log(`[Investigator] Investigation completeness: ${criticalCount}/${criticalCount} critical markers present (${totalPresent} total)`);

    // Log structural warnings (non-blocking)
    if (validation.structuralWarnings.length > 0) {
      for (const sw of validation.structuralWarnings) {
        console.warn(`[Investigator] Structural warning: ${sw}`);
      }
    }

    // Check semantic coherence — did the agent game the gate?
    if (!validation.coherent) {
      const warningList = validation.coherenceWarnings
        .map((w) => `  - ${w}`)
        .join('\n');
      console.warn(
        `[Investigator] INVESTIGATION INCOHERENT — PR #${detectedPR.number} has all markers but ` +
        `${validation.coherenceWarnings.length} coherence issue(s):\n${warningList}`,
      );

      // Close the PR — the investigation contradicts itself
      const closeComment =
        `Closing: the agent completed a thorough investigation but chose a band-aid fix ` +
        `instead of the correct approach it identified.\n\n` +
        `**Issues:**\n${validation.coherenceWarnings.map((w) => `- ${w}`).join('\n')}\n\n` +
        `The investigation findings have been added to the Linear ticket and moved to ` +
        `"Human Gate" for a human to implement the correct fix.`;
      try {
        execFileSync(
          'gh',
          ['pr', 'close', String(detectedPR.number), '--comment', closeComment],
          {
            encoding: 'utf-8',
            cwd: config.repoPath,
            env: { ...process.env, GH_TOKEN: config.githubToken, GH_PAGER: '' },
            timeout: 15_000,
          },
        );
        console.log(`[Investigator] Closed PR #${detectedPR.number} — moving to Human Gate`);
      } catch (closeErr) {
        console.warn(`[Investigator] Failed to close PR #${detectedPR.number}:`,
          closeErr instanceof Error ? closeErr.message : closeErr);
      }

      return {
        error,
        outcome: 'ticket_created',
        sessionId: resultMessage?.session_id,
        cost,
        needsHumanGate: true,
        summary: `PR #${detectedPR.number} was closed — agent identified the correct fix but deemed it beyond automated scope. ` +
          `Investigation findings added to Linear ticket for human action. ` +
          `Issues: ${validation.coherenceWarnings.join('; ')}`,
        fullOutput,
      };
    }

    return {
      error,
      outcome: 'pr_created',
      prNumber: detectedPR.number,
      prUrl: detectedPR.url,
      sessionId: resultMessage?.session_id,
      cost,
      summary: `Created PR #${detectedPR.number} to fix: ${error.title}`,
    };
  }

  // =========================================================================
  // LAYER 4: Check if Claude created a branch (structural evidence of work)
  // This runs BEFORE text heuristics because a branch is hard evidence of
  // code changes — headings like "## Root Cause" in a fix summary should
  // not be mistaken for bail findings.
  // =========================================================================
  const branch = verifyBranchCreated(linearTicketId, config);
  if (branch) {
    // Check if the branch actually has commits ahead of main — the agent
    // may have created the branch (git checkout -b) but never committed.
    let hasCommits = false;
    try {
      // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- branch name from verified git output
      const diffCount = execSync(
        `git rev-list --count main..${branch}`,
        { encoding: 'utf-8', cwd: config.repoPath, timeout: 10_000 },
      ).trim();
      hasCommits = parseInt(diffCount, 10) > 0;
    } catch {
      // If the branch doesn't exist locally (only remote), try with origin/
      try {
        const diffCount = execSync(
          `git rev-list --count main..origin/${branch}`,
          { encoding: 'utf-8', cwd: config.repoPath, timeout: 10_000 },
        ).trim();
        hasCommits = parseInt(diffCount, 10) > 0;
      } catch {
        console.warn(`[Investigator] Could not determine commit count for branch "${branch}"`);
      }
    }

    if (!hasCommits) {
      // Branch exists but has no commits — agent created branch but ran out of
      // turns before committing. Clean up and fall through to bail detection.
      console.warn(`[Investigator] Branch "${branch}" exists but has no commits ahead of main — cleaning up`);
      try {
        execSync(`git push origin --delete ${branch}`, {
          encoding: 'utf-8', cwd: config.repoPath, timeout: 15_000,
          env: { ...process.env, GH_TOKEN: config.githubToken, GH_PAGER: '' },
        });
        console.log(`[Investigator] Deleted empty branch "${branch}"`);
      } catch {
        console.warn(`[Investigator] Failed to delete empty branch "${branch}" — non-critical`);
      }
      // Fall through to Layer 5 (text heuristics / bail)
    } else {
      console.log(`[Investigator] Branch "${branch}" exists with commits but no PR — attempting recovery...`);

      // Try to create the PR ourselves
      const recoveryPR = attemptPRCreation(branch, error.title, linearTicketId, fullOutput, config);
      if (recoveryPR) {
        return {
          error,
          outcome: 'pr_created',
          prNumber: recoveryPR.number,
          prUrl: recoveryPR.url,
          sessionId: resultMessage?.session_id,
          cost,
          summary: `Created PR #${recoveryPR.number} (recovery) to fix: ${error.title}`,
        };
      }

      // Recovery failed — report as ticket_created with clear context
      console.warn(`[Investigator] Branch "${branch}" exists but PR creation also failed — partial work detected`);
      const manualPRUrl = `https://github.com/${config.githubRepo}/compare/main...${encodeURIComponent(branch)}?expand=1`;
      return {
        error,
        outcome: 'ticket_created',
        sessionId: resultMessage?.session_id,
        cost,
        summary: `Agent pushed code to branch \`${branch}\` but failed to create a PR. ` +
          `Create one manually: ${manualPRUrl}`,
        fullOutput,
      };
    }
  }

  // =========================================================================
  // LAYER 5: Check for investigation findings in text output
  // NOTE: This layer is suppressed if code-change-positive signals are
  // detected (detectCodeChangeSignals), so "## Root Cause" in a fix summary
  // won't be mistaken for bail findings.
  // =========================================================================
  const hasFindings = detectInvestigationFindings(fullOutput);
  if (hasFindings) {
    console.log(`[Investigator] Detected investigation findings (no fix possible)`);
    return {
      error,
      outcome: 'ticket_created',
      sessionId: resultMessage?.session_id,
      cost,
      summary: `Blocked on: ${error.title}. Findings logged to Linear ticket.`,
      fullOutput,
    };
  }

  // =========================================================================
  // Fallthrough: No PR, no findings, no branch — log diagnostics
  // =========================================================================
  const reason = resultSubtype !== 'success' && resultSubtype !== 'unknown'
    ? ` (session ended with: ${resultSubtype})`
    : '';
  console.log(`[Investigator] No PR, findings, or branch detected${reason}`);

  let summary: string;
  if (resultSubtype === 'error_max_turns') {
    summary = `Agent ran out of turns (${turns}) while investigating: ${error.title}. ` +
      `The investigation was incomplete — no code was committed and no findings were produced. ` +
      `This error may need a human to investigate.`;
  } else if (resultSubtype === 'error_max_budget_usd') {
    summary = `Agent exceeded budget while investigating: ${error.title}. ` +
      `The investigation was incomplete. This error may need a human to investigate.`;
  } else {
    summary = `Investigation completed but no PR was created for: ${error.title}${reason}`;
  }

  return {
    error,
    outcome: 'skipped',
    sessionId: resultMessage?.session_id,
    cost,
    summary,
    fullOutput,
  };
}

// ---------------------------------------------------------------------------
// Code-change positive signal detection
// ---------------------------------------------------------------------------

/**
 * Detect if Claude's output contains clear indicators that a code change
 * was successfully made (branch created, fix applied, code pushed, etc.).
 *
 * When these signals are present, headings like "## Root Cause" are part of
 * a fix summary — not a bail message — and should NOT trigger findings detection.
 */
export function detectCodeChangeSignals(output: string): boolean {
  const positiveSignals = [
    /fix (?:completed|applied|implemented)/i,
    /\*\*(?:branch|commit)\*\*:\s*\S/i,       // **Branch**: ... or **Commit**: ...
    /code pushed to remote/i,
    /pushed to (?:remote )?branch/i,
    /created (?:and pushed )?(?:branch|commit)/i,
    /git push/i,
    /\bgit checkout -b agent0\//i,
    /✅\s*(?:code pushed|fix applied|changes committed)/i,
    /## Fix (?:Applied|Completed|Implemented)/i,
  ];

  return positiveSignals.some((re) => re.test(output));
}

// ---------------------------------------------------------------------------
// Investigation findings detection (broad heuristics)
// ---------------------------------------------------------------------------

/**
 * Detect if Claude's output contains investigation findings, even if it
 * didn't use the exact heading format we instructed. Checks multiple
 * patterns to be resilient to formatting variations.
 *
 * IMPORTANT: Returns false if code-change-positive signals are detected,
 * since headings like "## Root Cause" in a fix summary describe context
 * for the fix, not a bail situation.
 */
export function detectInvestigationFindings(output: string): boolean {
  // If Claude successfully made code changes, don't treat root-cause
  // explanations in the fix summary as bail findings
  if (detectCodeChangeSignals(output)) return false;

  // Exact headings we instruct Claude to use
  if (output.includes('## INVESTIGATION FINDINGS')) return true;
  if (output.includes('## Investigation Findings')) return true;
  if (output.includes('## Why This Needs Human Attention')) return true;
  if (output.includes('INVESTIGATION FINDINGS')) return true;

  // Common variations Claude might use instead
  if (output.includes('## Findings')) return true;
  if (output.includes('## Root Cause Analysis')) return true;
  if (output.includes('## Root Cause')) return true;

  // Check for our bail template's HTML comment marker
  if (output.includes('<!-- agent0-error-id:') && !output.includes('github.com') ) return true;

  // If output mentions "cannot fix" / "unable to fix" / "needs human" patterns
  // AND is substantial (not just a short error message), treat as findings
  if (output.length > 500) {
    const bailSignals = [
      /cannot (?:be )?fix(?:ed)?/i,
      /unable to (?:create|fix|resolve)/i,
      /needs? human (?:attention|intervention|review)/i,
      /beyond (?:the )?scope/i,
      /requires? (?:manual|human)/i,
    ];
    const matchCount = bailSignals.filter((re) => re.test(output)).length;
    // Require at least 2 bail signals to avoid false positives
    if (matchCount >= 2) return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Investigation completeness validation
// ---------------------------------------------------------------------------

/**
 * Investigation markers split into two tiers:
 *
 * CRITICAL — must always be present. These prove the agent actually
 *   traced backwards, compared with codebase patterns, and formed a
 *   root-cause hypothesis before writing code.
 *
 * STRUCTURAL — expected but waivable. If all critical markers are
 *   present, a missing structural marker produces a warning (not a
 *   rejection). This prevents false-positive rejections when the agent
 *   did the right analysis but skipped a formality marker (e.g. "FIX
 *   BELONGS IN:" is self-evident when adopting the canonical pattern).
 */
const CRITICAL_MARKERS = [
  { step: 3, marker: 'WHY-1:', label: 'Trace backwards (5-whys)' },
  { step: 4, marker: 'COMPARISON:', label: 'Compare with codebase patterns' },
  { step: 4, marker: 'CANONICAL PATTERN:', label: 'Identify canonical pattern' },
  { step: 7, marker: 'ROOT CAUSE:', label: 'Root cause hypothesis' },
] as const;

const STRUCTURAL_MARKERS = [
  { step: 6, marker: 'FIX BELONGS IN:', label: 'Identify correct fix layer' },
] as const;

/** All markers combined (used for reporting) */
const ALL_INVESTIGATION_MARKERS = [...CRITICAL_MARKERS, ...STRUCTURAL_MARKERS];

export interface InvestigationValidation {
  /** True if all CRITICAL markers are present */
  complete: boolean;
  coherent: boolean;
  presentMarkers: string[];
  /** Critical markers that are missing — these cause rejection */
  missingMarkers: { step: number; marker: string; label: string }[];
  /** Structural markers that are missing — these produce warnings but not rejection */
  structuralWarnings: string[];
  coherenceWarnings: string[];
}

/** Check if a marker (or its bold markdown variant) exists in the output */
function markerPresent(output: string, marker: string): boolean {
  // Plain text
  if (output.includes(marker)) return true;
  // Bold variant: **WHY-1:** or **ROOT CAUSE:**
  const boldVariant = `**${marker.replace(':', '')}:**`;
  if (output.includes(boldVariant)) return true;
  // Bold variant 2: **WHY-1**:
  const boldVariant2 = `**${marker.replace(':', '')}**:`;
  if (output.includes(boldVariant2)) return true;
  return false;
}

/**
 * Validate that the agent's output contains all required investigation markers
 * AND that the investigation is internally coherent (agent isn't gaming the gate).
 *
 * Uses a tiered approach:
 * - CRITICAL markers must all be present or the PR is rejected
 * - STRUCTURAL markers produce warnings but don't cause rejection
 *
 * Coherence checks catch patterns where the agent:
 * - Says the fix belongs at the crash site (contradicting the gate's premise)
 * - Identifies the canonical pattern but dismisses it as "out of scope"
 * - Explicitly negates the NOT AT CRASH SITE marker
 */
export function validateInvestigationCompleteness(output: string): InvestigationValidation {
  const presentMarkers: string[] = [];
  const missingMarkers: { step: number; marker: string; label: string }[] = [];
  const structuralWarnings: string[] = [];

  // Check critical markers — all must be present
  for (const { step, marker, label } of CRITICAL_MARKERS) {
    if (markerPresent(output, marker)) {
      presentMarkers.push(marker);
    } else {
      missingMarkers.push({ step, marker, label });
    }
  }

  // Check structural markers — missing ones produce warnings, not rejections
  for (const { marker, label } of STRUCTURAL_MARKERS) {
    if (markerPresent(output, marker)) {
      presentMarkers.push(marker);
    } else {
      structuralWarnings.push(`Step 6 marker "${marker}" (${label}) was not printed — investigation accepted but agent should include this step`);
    }
  }

  // -------------------------------------------------------------------------
  // Semantic coherence checks
  // -------------------------------------------------------------------------
  const coherenceWarnings: string[] = [];

  // Check 1: Agent says fix IS at the crash site (negating the gate)
  // Extract the text after "NOT AT CRASH SITE BECAUSE:" (plain or bold)
  const notAtCrashMatch = output.match(
    /(?:\*\*)?NOT AT CRASH SITE(?: BECAUSE)?(?:\*\*)?:\s*(.+?)(?:\n|$)/i,
  );
  if (notAtCrashMatch) {
    const reason = notAtCrashMatch[1].toLowerCase();
    const crashSiteAffirmations = [
      /crash site (?:is|are) (?:the )?correct/i,
      /is the (?:correct|right) (?:fix )?location/i,
      /(?:the|this) is (?:the )?correct/i,
      /fix (?:does )?belong(?:s)? at the crash/i,
      /crash site is (?:where|the place)/i,
    ];
    if (crashSiteAffirmations.some((re) => re.test(reason))) {
      coherenceWarnings.push(
        'Agent stated "NOT AT CRASH SITE BECAUSE" but then affirmed the crash site IS the correct location. ' +
        'This contradicts the investigation protocol — the crash site is almost never the right fix layer.',
      );
    }
  }

  // Check 2: Agent identifies canonical pattern but dismisses as "out of scope"
  // or "larger change" or "beyond scope of automated fix"
  const scopeDismissals = [
    /larger (?:change|refactor).*(?:beyond|outside|out of).*scope/i,
    /(?:beyond|outside|out of).*scope.*(?:automated|auto)/i,
    /(?:refactor|rewrite).*(?:too large|too big|larger)/i,
    /(?:beyond|outside).*scope.*(?:fix|change|refactor)/i,
  ];
  const hasCanonicalPattern = markerPresent(output, 'CANONICAL PATTERN:');
  if (hasCanonicalPattern && scopeDismissals.some((re) => re.test(output))) {
    coherenceWarnings.push(
      'Agent identified a CANONICAL PATTERN but dismissed adopting it as "out of scope" or "too large". ' +
      'If the canonical pattern is the right fix, the agent should either implement it or BAIL — not apply a band-aid.',
    );
  }

  return {
    complete: missingMarkers.length === 0,
    coherent: coherenceWarnings.length === 0,
    presentMarkers,
    missingMarkers,
    structuralWarnings,
    coherenceWarnings,
  };
}

// ---------------------------------------------------------------------------
// Mode B: Review Response (Session Resume)
// ---------------------------------------------------------------------------

export async function respondToReview(
  comments: ReviewComment[],
  prNumber: number,
  config: ActionConfig,
): Promise<CostEntry> {
  const startTime = Date.now();

  const { query } = await loadClaudeSDK();

  const prompt = buildReviewResponsePrompt(comments, prNumber);

  const options: Record<string, unknown> = {
    model: config.claudeModel,
    maxTurns: 30,
    allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob'],
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    cwd: config.repoPath,
    systemPrompt: buildSystemPromptAppendix(
      // Minimal error stub — review mode uses the review prompt, not investigation prompt
      { title: '', message: '', service: config.datadogService } as DatadogError,
      config,
      'REVIEW', // placeholder — branch already exists in review mode
    ),
    env: {
      ...process.env,
      GH_TOKEN: config.githubToken,
      ANTHROPIC_API_KEY: config.anthropicApiKey,
    },
  };

  let resultMessage: SDKResultMessage | null = null;

  try {
    for await (const message of query({ prompt, options })) {
      if (message.type === 'result') {
        resultMessage = message as unknown as SDKResultMessage;
      }
    }
  } catch (err) {
    console.error('Claude Agent SDK error during review response:', err);
  }

  const durationMs = Date.now() - startTime;

  if (resultMessage) {
    return extractCostEntry(resultMessage, 'review_revision', durationMs);
  }

  return {
    timestamp: new Date().toISOString(),
    action: 'review_revision',
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    turns: 0,
    modelUsage: {},
    durationMs,
  };
}
