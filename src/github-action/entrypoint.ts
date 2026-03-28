/**
 * Entrypoint for the Datadog Error Patrol GitHub Action
 *
 * Three run modes:
 *   - cron: Discover new errors from Datadog, investigate, create PRs or Linear tickets
 *   - pr_review: Respond to review comments on agent0 PRs
 *   - learn: Extract learnings from merged agent0 PRs
 */

import { execSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ActionConfig, CostEntry, RunMode, RunSummary } from './types';
import { fetchDatadogErrors } from './datadog-errors';
import { deduplicateErrors } from './deduplicator';
import { investigateError } from './investigator';
import { postOrUpdateCostComment, writeJobSummary } from './cost-tracker';
import { handleReviewResponse } from './review-handler';
import { extractLearnings } from './learnings-extractor';
import { log } from './logger';
import {
  createInvestigationTicket,
  updateTicketWithPR,
  updateTicketAsBlocked,
  moveTicketToHumanGate,
  moveTicketToDone,
  extractTicketIdFromBranch,
} from './linear-integration';
import { resolveGitHubToken } from '../lib/github-app-token';

// ---------------------------------------------------------------------------
// Config Parsing
// ---------------------------------------------------------------------------

export function detectRunMode(): RunMode | null {
  const eventName = process.env.GITHUB_EVENT_NAME;
  const runModeOverride = process.env.RUN_MODE;

  // Explicit override from workflow
  if (runModeOverride === 'cron' || runModeOverride === 'pr_review' || runModeOverride === 'learn') {
    return runModeOverride;
  }

  switch (eventName) {
    case 'schedule':
    case 'workflow_dispatch':
      return 'cron';
    case 'pull_request_review':
      return 'pr_review';
    case 'pull_request': {
      // Check if merged
      const merged = process.env.PR_MERGED === 'true';
      if (merged) return 'learn';
      // PR closed without merge (or reopened) -- nothing to do, exit cleanly
      return null;
    }
    default:
      throw new Error(`Unknown GitHub event: ${eventName}`);
  }
}

export async function parseConfig(): Promise<ActionConfig | null> {
  const runMode = detectRunMode();
  if (runMode === null) return null;

  // Resolve GitHub token: prefer App credentials, fall back to env vars
  let githubToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
  const tokenResult = await resolveGitHubToken();
  if (tokenResult) {
    githubToken = tokenResult.token;
    if (tokenResult.source === 'github_app') {
      log.info('GitHub token generated from App credentials');
      process.env.GH_TOKEN = githubToken;
      process.env.GITHUB_TOKEN = githubToken;
    }
  }

  return {
    runMode,
    datadogService: process.env.DATADOG_SERVICE || '',
    datadogSources: (process.env.DATADOG_SOURCES || 'error_tracking').split(',').map((s) => s.trim()),
    datadogTags: (process.env.DATADOG_TAGS || '').split(',').map((s) => s.trim()).filter(Boolean),
    datadogApiKey: process.env.DATADOG_API_KEY || '',
    datadogAppKey: process.env.DATADOG_APP_KEY || '',
    datadogSite: process.env.DD_SITE || process.env.DATADOG_SITE || 'datadoghq.com',
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
    githubToken,
    githubRepo: process.env.GITHUB_REPOSITORY || '',
    repoPath: process.env.GITHUB_WORKSPACE || process.cwd(),
    claudeModel: process.env.CLAUDE_MODEL || 'opus',
    maxErrors: parseInt(process.env.MAX_ERRORS || '1', 10),
    maxBudgetPerError: parseFloat(process.env.MAX_BUDGET_PER_ERROR || '5'),
    maxBudgetPerRun: parseFloat(process.env.MAX_BUDGET_PER_RUN || '10'),
    maxReviewRounds: parseInt(process.env.MAX_REVIEW_ROUNDS || '5', 10),
    timeWindowHours: parseInt(process.env.TIME_WINDOW_HOURS || '24', 10),
    prNumber: process.env.PR_NUMBER ? parseInt(process.env.PR_NUMBER, 10) : undefined,
    prMerged: process.env.PR_MERGED === 'true',
    debug: process.env.AGENT0_DEBUG === 'true',
    linearApiKey: process.env.LINEAR_API_KEY || '',
    linearTeamKey: process.env.LINEAR_TEAM_KEY || 'ROB',
  };
}

// ---------------------------------------------------------------------------
// Self-Review Detection
// ---------------------------------------------------------------------------

/**
 * Detect if a pull_request_review event was triggered by the agent's own
 * token (PAT user or GitHub App bot). This prevents infinite loops where
 * the agent's review comments/pushes fire pull_request_review events.
 *
 * Returns true if we should skip this run (the review was self-triggered).
 */
function isSelfTriggeredReview(): boolean {
  const reviewAuthor = process.env.REVIEW_AUTHOR;
  if (!reviewAuthor) return false;

  // Strategy 1: Check against the authenticated identity.
  // For GitHub App tokens, `gh api user` fails, so we try the App bot login
  // format: {app-slug}[bot] (e.g. "agent0-app[bot]")
  try {
    const ghUser = execSync('gh api user --jq .login', {
      encoding: 'utf-8',
      timeout: 10_000,
      env: { ...process.env, GH_PAGER: '' },
    }).trim();

    if (ghUser && ghUser.toLowerCase() === reviewAuthor.toLowerCase()) {
      return true;
    }
  } catch {
    // gh api user fails for App installation tokens — check the App bot name
    if (process.env.GITHUB_APP_BOT_NAME) {
      const botLogin = `${process.env.GITHUB_APP_BOT_NAME}[bot]`;
      if (botLogin.toLowerCase() === reviewAuthor.toLowerCase()) {
        return true;
      }
    }
  }

  // Strategy 2: Check if the review author is a bot (suffix [bot])
  if (reviewAuthor.endsWith('[bot]')) {
    return true;
  }

  // Strategy 3: Check against the PR author (if the agent created the PR,
  // its reviews on its own PR are definitely self-triggered)
  const prNumber = process.env.PR_NUMBER;
  if (prNumber) {
    try {
      const prAuthor = execSync(
        `gh pr view ${prNumber} --json author --jq '.author.login'`,
        {
          encoding: 'utf-8',
          timeout: 10_000,
          env: { ...process.env, GH_PAGER: '' },
        },
      ).trim();

      if (prAuthor && prAuthor.toLowerCase() === reviewAuthor.toLowerCase()) {
        return true;
      }
    } catch {
      // Ignore — we'll proceed with the review
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// PR Branch Helper
// ---------------------------------------------------------------------------

function getBranchForPR(prNumber: number, cwd?: string): string | null {
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- prNumber is an integer from GHA event context
    const result = execSync(`gh pr view ${prNumber} --json headRefName --jq '.headRefName'`, {
      encoding: 'utf-8',
      cwd,
      env: { ...process.env, GH_PAGER: '' },
      timeout: 15_000,
    });
    return result.trim() || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Auto-Merge Helper
// ---------------------------------------------------------------------------

function enableAutoMerge(prNumber: number, cwd?: string): void {
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- prNumber is an integer from GHA event context
    execSync(`gh pr merge ${prNumber} --auto --squash`, {
      encoding: 'utf-8',
      cwd,
      env: { ...process.env, GH_PAGER: '' },
      timeout: 30_000,
    });
    log.success(`Auto-merge enabled for PR #${prNumber}`);
  } catch (err) {
    log.warn(`Failed to enable auto-merge for PR #${prNumber}`);
    log.errorDetail('auto-merge error:', err);
  }
}

// ---------------------------------------------------------------------------
// Structured Report
// ---------------------------------------------------------------------------

interface RunReport {
  runId: string;
  mode: string;
  timestamp: string;
  durationMs: number;
  repo: string;
  config: {
    service: string;
    sources: string[];
    maxErrors: number;
    maxBudgetPerError: number;
    maxBudgetPerRun: number;
    claudeModel: string;
    timeWindowHours: number;
  };
  investigations: Array<{
    fingerprint: string;
    title: string;
    outcome: string;
    linearTicket?: { identifier: string; url: string };
    pr?: { number: number; url: string };
    cost: { usd: number; inputTokens: number; outputTokens: number; turns: number; durationMs: number };
    sessionId?: string;
  }>;
  totalCost: { usd: number; inputTokens: number; outputTokens: number };
  events: Array<{ timestamp: string; level: string; component: string; message: string }>;
  exitCode: number;
}

function writeRunReport(report: RunReport, repoPath: string): void {
  try {
    const logsDir = join(repoPath, '.agent0', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const reportPath = join(logsDir, 'run-report.json');
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    log.debug(`Run report written to ${reportPath}`);
  } catch (err) {
    log.errorDetail('Failed to write run report:', err);
  }
}

// ---------------------------------------------------------------------------
// Mode: Cron (New Error Discovery)
// ---------------------------------------------------------------------------

interface DiscoveryResult {
  costEntries: CostEntry[];
  summary: RunSummary;
}

async function handleNewErrorDiscovery(config: ActionConfig): Promise<DiscoveryResult> {
  const allCostEntries: CostEntry[] = [];
  let runCostTotal = 0;

  const summary: RunSummary = {
    mode: 'cron',
    repo: config.githubRepo,
    errorsFetched: 0,
    duplicatesSkipped: 0,
    investigations: [],
    overallSummary: '',
  };

  // -- Fetch errors from Datadog --
  const errors = await log.group(`Datadog Fetch (service: ${config.datadogService})`, async () => {
    log.setComponent('datadog');
    log.info(`Fetching errors (sources: ${config.datadogSources.join(', ')})`);
    const result = await fetchDatadogErrors(config);
    summary.errorsFetched = result.length;
    if (result.length === 0) {
      log.info('No new errors found');
    } else {
      log.success(`Found ${result.length} candidate errors`);
    }
    return result;
  });

  if (errors.length === 0) {
    summary.overallSummary = `Fetched 0 errors from Datadog for service \`${config.datadogService}\`. Nothing to investigate.`;
    return { costEntries: allCostEntries, summary };
  }

  // -- Deduplicate --
  const newErrors = await log.group('Deduplication', async () => {
    log.setComponent('dedup');
    const dedupResult = await deduplicateErrors(errors, config);
    summary.duplicatesSkipped = dedupResult.duplicates.length;

    if (dedupResult.duplicates.length > 0) {
      log.info(`Skipped ${dedupResult.duplicates.length} duplicates`);
    }

    const selected = dedupResult.unique.slice(0, config.maxErrors);
    log.success(`${dedupResult.unique.length} unique errors, investigating top ${selected.length}`);
    return selected;
  });

  // -- Investigate each error --
  for (const error of newErrors) {
    if (runCostTotal >= config.maxBudgetPerRun) {
      log.warn(`Run budget exhausted ($${runCostTotal.toFixed(2)} >= $${config.maxBudgetPerRun}), stopping`);
      break;
    }

    await log.group(`Investigation: ${error.title.slice(0, 80)}`, async () => {
      log.setComponent('investigation');
      log.kv('Fingerprint', error.fingerprint);
      log.kv('Occurrences', `${error.count} in last ${config.timeWindowHours}h`);
      if (error.resource) log.kv('Resource', error.resource);

      // Step 1: Create Linear ticket
      let linearTicketId: string;
      let linearTicketUrl: string;
      let linearTicketUuid: string;
      try {
        log.setComponent('linear');
        const ticket = await createInvestigationTicket(error, config);
        linearTicketId = ticket.identifier;
        linearTicketUrl = ticket.url;
        linearTicketUuid = ticket.id;
        log.success(`Linear ticket: ${linearTicketId} (${linearTicketUrl})`);
      } catch (err) {
        log.error(`Linear ticket creation failed for "${error.title.slice(0, 80)}"`);
        log.errorDetail('Linear API error:', err);
        summary.investigations.push({
          title: error.title.slice(0, 100),
          fingerprint: error.fingerprint,
          outcome: 'error',
          summary: `Linear ticket creation failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        return; // skip this error (inside async group callback)
      }

      // Step 2: Investigate with Claude
      log.setComponent('claude');
      log.info('Starting Claude investigation...');
      const result = await investigateError(error, config, linearTicketId);
      allCostEntries.push(result.cost);
      runCostTotal += result.cost.costUsd;

      log.separator();
      const outcomeColor = result.outcome === 'pr_created' ? 'success' : result.outcome === 'error' ? 'error' : 'info';
      log[outcomeColor](`Outcome: ${result.outcome} | Cost: $${result.cost.costUsd.toFixed(2)} | Turns: ${result.cost.turns}`);
      if (result.sessionId) log.meta(`Session: ${result.sessionId}`);

      summary.investigations.push({
        title: error.title.slice(0, 100),
        fingerprint: error.fingerprint,
        outcome: result.outcome,
        prNumber: result.prNumber,
        linearTicketUrl,
        linearTicketIdentifier: linearTicketId,
        summary: result.summary,
      });

      // Step 3: Post-investigation actions
      log.setComponent('post');
      if (result.prNumber) {
        enableAutoMerge(result.prNumber, config.repoPath);
        postOrUpdateCostComment(result.prNumber, result.cost, config.repoPath, result.sessionId);

        // Ensure agent0-error label exists, then add it
        try {
          // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- hardcoded label name, runs only in GHA runner
          execSync(`gh label create "agent0-error" --color 09D1F7 --description "Auto-created by Agent0 Error Patrol" --force`, {
            encoding: 'utf-8',
            cwd: config.repoPath,
            env: { ...process.env, GH_PAGER: '' },
            timeout: 10_000,
          });
        } catch {
          // Label may already exist or repo may not support labels
        }
        try {
          // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- prNumber is an integer from investigation result
          execSync(`gh pr edit ${result.prNumber} --add-label "agent0-error"`, {
            encoding: 'utf-8',
            cwd: config.repoPath,
            env: { ...process.env, GH_PAGER: '' },
            timeout: 10_000,
          });
        } catch {
          log.debug(`Failed to add label to PR #${result.prNumber}`);
        }

        // Update Linear ticket: link PR + move to "In Review"
        try {
          const prUrl = result.prUrl || `https://github.com/${config.githubRepo}/pull/${result.prNumber}`;
          await updateTicketWithPR(linearTicketUuid, result.prNumber, prUrl, config.linearTeamKey);
        } catch (err) {
          log.warn(`Failed to update Linear ticket with PR`);
          log.errorDetail('Linear error:', err);
        }
      } else if (result.outcome === 'ticket_created') {
        // Agent couldn't fix — update Linear ticket with findings
        try {
          const findings = result.fullOutput || result.summary;
          await updateTicketAsBlocked(linearTicketUuid, findings, config.linearTeamKey);

          // If the agent completed investigation but the fix is beyond automated scope,
          // move to "Human Gate" so a human picks it up with full context
          if (result.needsHumanGate) {
            await moveTicketToHumanGate(linearTicketUuid, config.linearTeamKey);
            log.info(`Linear ticket moved to "Human Gate" — agent identified fix but needs human implementation`);
          }
        } catch (err) {
          log.warn(`Failed to update Linear ticket as blocked`);
          log.errorDetail('Linear error:', err);
        }
      } else {
        // Investigation completed but no actionable output — still move to "In Review"
        try {
          await updateTicketAsBlocked(
            linearTicketUuid,
            result.summary || 'Investigation completed without a fix or clear findings.',
            config.linearTeamKey,
          );
        } catch (err) {
          log.warn(`Failed to update Linear ticket`);
          log.errorDetail('Linear error:', err);
        }
      }
    });
  }

  return { costEntries: allCostEntries, summary };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const startTime = Date.now();
  const config = await parseConfig();

  if (!config) {
    log.info('Nothing to do (PR closed without merge)');
    return;
  }

  log.header(`Agent0 Error Patrol — ${config.runMode}`);
  log.kv('Repository', config.githubRepo);
  log.kv('Model', config.claudeModel);
  if (config.runMode === 'cron') {
    log.kv('Service', config.datadogService);
    log.kv('Max errors', config.maxErrors);
    log.kv('Budget', `$${config.maxBudgetPerRun}/run, $${config.maxBudgetPerError}/error`);
  }
  console.log('');

  let costEntries: CostEntry[] = [];
  let runSummary: RunSummary | undefined;

  switch (config.runMode) {
    case 'cron': {
      const result = await handleNewErrorDiscovery(config);
      costEntries = result.costEntries;
      runSummary = result.summary;
      break;
    }

    case 'pr_review': {
      // Guard: skip if this review was submitted by the agent's own PAT user
      if (isSelfTriggeredReview()) {
        log.info(`Skipping self-triggered review (author: ${process.env.REVIEW_AUTHOR})`);
        return;
      }

      const entry = await log.group(`Review Response (PR #${config.prNumber})`, async () => {
        log.setComponent('review');
        return handleReviewResponse(config);
      });
      if (entry) costEntries = [entry];

      // After addressing review comments, move the Linear ticket to "Human Gate"
      if (entry && config.prNumber) {
        try {
          const branchName = getBranchForPR(config.prNumber, config.repoPath);
          const ticketIdentifier = branchName ? extractTicketIdFromBranch(branchName) : null;
          if (ticketIdentifier) {
            const { getLinearClient } = await import('../linear');
            const linear = getLinearClient(config.linearApiKey);
            const ticket = await linear.findTicketByIdentifier(ticketIdentifier);
            if (ticket) {
              await moveTicketToHumanGate(ticket.id, config.linearTeamKey);
              log.success(`Linear ticket ${ticketIdentifier} moved to "Human Gate"`);
            }
          }
        } catch (err) {
          log.warn(`Failed to move Linear ticket to Human Gate`);
          log.errorDetail('Linear error:', err);
        }
      }

      runSummary = {
        mode: 'pr_review',
        repo: config.githubRepo,
        errorsFetched: 0,
        duplicatesSkipped: 0,
        investigations: [{
          title: 'Review response',
          fingerprint: '',
          outcome: entry ? 'pr_created' : 'skipped',
          prNumber: config.prNumber,
          summary: entry
            ? `Addressed review feedback (cost: $${entry.costUsd.toFixed(2)})`
            : `No review response needed`,
        }],
        overallSummary: '',
      };
      break;
    }

    case 'learn': {
      const result = await log.group(`Learning Extraction (PR #${config.prNumber})`, async () => {
        log.setComponent('learn');
        return extractLearnings(config);
      });

      log.info(`Learnings: ${result.newLearningsCount} new, ${result.totalLearningsCount} total, committed: ${result.committed}`);

      // Move Linear ticket to "Done" now that the PR is merged
      if (config.prNumber) {
        await log.group('Linear Ticket Completion', async () => {
          log.setComponent('linear');
          try {
            const branchName = getBranchForPR(config.prNumber!, config.repoPath);
            const ticketIdentifier = branchName ? extractTicketIdFromBranch(branchName) : null;
            if (ticketIdentifier) {
              const { getLinearClient } = await import('../linear');
              const linear = getLinearClient(config.linearApiKey);
              const ticket = await linear.findTicketByIdentifier(ticketIdentifier);
              if (ticket) {
                await moveTicketToDone(ticket.id, config.linearTeamKey);
                log.success(`Linear ticket ${ticketIdentifier} moved to "Done"`);
              } else {
                log.debug(`No Linear ticket found for ${ticketIdentifier}`);
              }
            } else {
              log.debug(`Branch "${branchName}" does not match agent0 naming convention, skipping Linear update`);
            }
          } catch (err) {
            log.warn(`Failed to move Linear ticket to Done`);
            log.errorDetail('Linear error:', err);
          }
        });
      }

      if (result.newLearningsCount > 0) {
        costEntries = [{
          timestamp: new Date().toISOString(),
          action: 'learn',
          costUsd: result.costUsd,
          inputTokens: 0,
          outputTokens: 0,
          turns: 0,
          modelUsage: {},
          durationMs: 0,
        }];
      }
      runSummary = {
        mode: 'learn',
        repo: config.githubRepo,
        errorsFetched: 0,
        duplicatesSkipped: 0,
        investigations: [{
          title: 'Learning extraction',
          fingerprint: '',
          outcome: 'skipped',
          prNumber: config.prNumber,
          summary: result.newLearningsCount > 0
            ? `Extracted ${result.newLearningsCount} new learnings (${result.totalLearningsCount} total)`
            : `No new learnings from PR #${config.prNumber}`,
        }],
        overallSummary: '',
      };
      break;
    }
  }

  // Always write job summary
  writeJobSummary(costEntries, runSummary);

  // Write structured JSON report
  const durationMs = Date.now() - startTime;
  const report: RunReport = {
    runId: process.env.GITHUB_RUN_ID || 'local',
    mode: config.runMode,
    timestamp: new Date().toISOString(),
    durationMs,
    repo: config.githubRepo,
    config: {
      service: config.datadogService,
      sources: config.datadogSources,
      maxErrors: config.maxErrors,
      maxBudgetPerError: config.maxBudgetPerError,
      maxBudgetPerRun: config.maxBudgetPerRun,
      claudeModel: config.claudeModel,
      timeWindowHours: config.timeWindowHours,
    },
    investigations: (runSummary?.investigations || []).map((inv) => ({
      fingerprint: inv.fingerprint,
      title: inv.title,
      outcome: inv.outcome,
      linearTicket: inv.linearTicketIdentifier
        ? { identifier: inv.linearTicketIdentifier, url: inv.linearTicketUrl || '' }
        : undefined,
      pr: inv.prNumber
        ? { number: inv.prNumber, url: `https://github.com/${config.githubRepo}/pull/${inv.prNumber}` }
        : undefined,
      cost: {
        usd: costEntries.find((c) => c.action === 'initial_investigation')?.costUsd || 0,
        inputTokens: costEntries.find((c) => c.action === 'initial_investigation')?.inputTokens || 0,
        outputTokens: costEntries.find((c) => c.action === 'initial_investigation')?.outputTokens || 0,
        turns: costEntries.find((c) => c.action === 'initial_investigation')?.turns || 0,
        durationMs: costEntries.find((c) => c.action === 'initial_investigation')?.durationMs || 0,
      },
      sessionId: undefined, // Session IDs are in the cost entries
    })),
    totalCost: {
      usd: costEntries.reduce((sum, e) => sum + e.costUsd, 0),
      inputTokens: costEntries.reduce((sum, e) => sum + e.inputTokens, 0),
      outputTokens: costEntries.reduce((sum, e) => sum + e.outputTokens, 0),
    },
    events: log.getEvents(),
    exitCode: 0,
  };

  writeRunReport(report, config.repoPath);

  // Final summary
  log.separator();
  const totalCost = costEntries.reduce((sum, e) => sum + e.costUsd, 0);
  if (totalCost > 0) {
    log.kv('Total cost', `$${totalCost.toFixed(2)}`);
  }
  log.kv('Duration', `${(durationMs / 1000).toFixed(1)}s`);

  // Fail the GHA if any investigation encountered an error
  const hasErrors = runSummary?.investigations.some((inv) => inv.outcome === 'error') ?? false;
  if (hasErrors) {
    const errorCount = runSummary!.investigations.filter((inv) => inv.outcome === 'error').length;
    report.exitCode = 1;
    writeRunReport(report, config.repoPath); // Update report with exit code
    log.error(`Error Patrol completed with ${errorCount} error(s)`);
    process.exit(1);
  }

  log.success('Error Patrol complete');
}

// Only run when executed directly, not when imported in tests
const isDirectExecution =
  typeof require !== 'undefined' && require.main === module;

if (isDirectExecution) {
  main().catch((err) => {
    log.error(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
    log.errorDetail('Stack:', err);
    process.exit(1);
  });
}

export { main };
