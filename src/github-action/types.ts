/**
 * Shared types for the Datadog Error Patrol GitHub Action.
 *
 * These types are used across all modules in src/github-action/.
 */

// ---------------------------------------------------------------------------
// Run Modes
// ---------------------------------------------------------------------------

export type RunMode = 'cron' | 'pr_review' | 'learn';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface ActionConfig {
  /** Run mode determined from GitHub event context */
  runMode: RunMode;

  /** Datadog service name to filter errors (e.g. 'live-api') */
  datadogService: string;

  /** Comma-separated Datadog sources to query (e.g. 'error_tracking,apm_traces') */
  datadogSources: string[];

  /** Additional Datadog tags for filtering */
  datadogTags: string[];

  /** Datadog API key */
  datadogApiKey: string;

  /** Datadog application key */
  datadogAppKey: string;

  /** Datadog site (e.g. 'datadoghq.com', 'datadoghq.eu', 'us5.datadoghq.com') */
  datadogSite: string;

  /** Anthropic API key */
  anthropicApiKey: string;

  /** GitHub token — generated from App credentials or read from GH_TOKEN/GITHUB_TOKEN */
  githubToken: string;

  /** GitHub repository in owner/repo format */
  githubRepo: string;

  /** Path to the checked-out repo on the runner */
  repoPath: string;

  /** Claude model to use (e.g. 'sonnet', 'opus') */
  claudeModel: string;

  /** Max errors to investigate per cron run */
  maxErrors: number;

  /** Max USD budget per single error investigation */
  maxBudgetPerError: number;

  /** Max total USD for entire cron run */
  maxBudgetPerRun: number;

  /** Max review revision rounds before stepping back */
  maxReviewRounds: number;

  /** Lookback window in hours for Datadog queries */
  timeWindowHours: number;

  /** PR number (only set in pr_review and learn modes) */
  prNumber?: number;

  /** Whether the PR was merged (only set in learn mode) */
  prMerged?: boolean;

  /** Enable debug logging */
  debug: boolean;

  /** Linear API key for ticket management */
  linearApiKey: string;

  /** Linear team key (e.g. "ROB") */
  linearTeamKey: string;
}

// ---------------------------------------------------------------------------
// Datadog Errors
// ---------------------------------------------------------------------------

export interface DatadogError {
  /** Datadog error fingerprint or trace ID */
  id: string;

  /** Which Datadog source this came from */
  source: 'error_tracking' | 'apm_trace';

  /** Error type + message */
  title: string;

  /** Full error message */
  message: string;

  /** Stack trace if available */
  stackTrace?: string;

  /** Datadog service name */
  service: string;

  /** Endpoint / resource name */
  resource?: string;

  /** Occurrence count in time window */
  count: number;

  /** ISO timestamp of first occurrence */
  firstSeen: string;

  /** ISO timestamp of most recent occurrence */
  lastSeen: string;

  /** Datadog tags */
  tags: string[];

  /** Trace ID for linking to Datadog UI */
  traceId?: string;

  /** Span ID */
  spanId?: string;

  /** Direct link to Datadog Error Tracking issue */
  errorTrackingUrl?: string;

  /** Datadog error fingerprint (may differ from id for APM traces) */
  fingerprint: string;

  // -- Extended Datadog fields (for PR context dump) --

  /** Raw error type from Datadog (e.g. "ArgumentError", "RuntimeError") */
  errorType?: string;

  /** Full raw error message (untruncated, unlike title) */
  rawMessage?: string;

  /** File path from Datadog error tracking */
  filePath?: string;

  /** Function name from Datadog */
  functionName?: string;

  /** Whether this is a crash */
  isCrash?: boolean;

  /** Platform (e.g. "elixir", "node") */
  platform?: string;

  /** First seen version */
  firstSeenVersion?: string;

  /** Last seen version */
  lastSeenVersion?: string;
}

// ---------------------------------------------------------------------------
// Investigation Results
// ---------------------------------------------------------------------------

export type InvestigationOutcome = 'pr_created' | 'ticket_created' | 'skipped' | 'error';

export interface InvestigationResult {
  /** The Datadog error that was investigated */
  error: DatadogError;

  /** What happened */
  outcome: InvestigationOutcome;

  /** PR number if a PR was created */
  prNumber?: number;

  /** PR URL */
  prUrl?: string;

  /** Linear ticket ID (UUID) if a ticket was created */
  linearTicketId?: string;

  /** Linear ticket identifier (e.g. "ROB-456") */
  linearTicketIdentifier?: string;

  /** Linear ticket URL */
  linearTicketUrl?: string;

  /** Claude session ID (for traceability in cost comments and logs) */
  sessionId?: string;

  /** Cost report for this investigation */
  cost: CostEntry;

  /** Summary of what the agent found/did */
  summary: string;

  /** Full Claude output (used by entrypoint to extract findings for Linear tickets) */
  fullOutput?: string;

  /**
   * When true, the Linear ticket should be moved to "Human Gate" instead of
   * "In Review". Used when the agent completed a thorough investigation but
   * determined the correct fix is beyond automated scope — a human needs to
   * decide how to proceed.
   */
  needsHumanGate?: boolean;
}

// ---------------------------------------------------------------------------
// Cost Tracking
// ---------------------------------------------------------------------------

export interface CostEntry {
  /** ISO timestamp of when this interaction happened */
  timestamp: string;

  /** Type of interaction */
  action: 'initial_investigation' | 'review_revision' | 'followup' | 'learn';

  /** Total cost in USD */
  costUsd: number;

  /** Total input tokens consumed */
  inputTokens: number;

  /** Total output tokens consumed */
  outputTokens: number;

  /** Number of conversational turns */
  turns: number;

  /** Per-model breakdown */
  modelUsage: Record<string, ModelUsage>;

  /** Wall-clock duration in milliseconds */
  durationMs: number;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface CostReport {
  /** Datadog error fingerprint this report is for */
  errorFingerprint: string;

  /** All investigation interactions for this error */
  investigations: CostEntry[];

  /** Cumulative cost in USD */
  totalCostUsd: number;

  /** Cumulative input tokens */
  totalInputTokens: number;

  /** Cumulative output tokens */
  totalOutputTokens: number;

  /** Cumulative turns */
  totalTurns: number;
}

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

export interface PRWithFiles {
  number: number;
  files: Array<{ filename: string }>;
}

export interface DeduplicationResult {
  /** Whether this error is a duplicate */
  isDuplicate: boolean;

  /** Existing PR number if found */
  existingPrNumber?: number;

  /** Reason for dedup (fingerprint match, file overlap) */
  reason?: 'fingerprint_match' | 'file_overlap';

  /** The overlapping PR if file overlap was detected */
  overlappingPr?: PRWithFiles;
}

// ---------------------------------------------------------------------------
// Review Handling
// ---------------------------------------------------------------------------

export interface ReviewComment {
  id: number;
  user: { login: string };
  body: string;
  path?: string;
  line?: number;
  created_at: string;
  diff_hunk?: string;
}

export interface ReviewData {
  comments: ReviewComment[];
  reviewRound: number;
}

// ---------------------------------------------------------------------------
// Learnings
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Run Summary
// ---------------------------------------------------------------------------

export interface RunSummary {
  /** Which mode the run executed in */
  mode: RunMode;

  /** GitHub repo (owner/repo) for building links */
  repo: string;

  /** Total candidate errors fetched from Datadog (cron mode) */
  errorsFetched: number;

  /** Number of duplicates skipped */
  duplicatesSkipped: number;

  /** Per-error investigation summaries */
  investigations: Array<{
    title: string;
    fingerprint: string;
    outcome: InvestigationOutcome | 'duplicate';
    prNumber?: number;
    linearTicketUrl?: string;
    linearTicketIdentifier?: string;
    summary: string;
  }>;

  /** Overall run summary line */
  overallSummary: string;
}

// ---------------------------------------------------------------------------
// Learnings
// ---------------------------------------------------------------------------

export interface LearningsResult {
  /** Number of new learnings extracted */
  newLearningsCount: number;

  /** Number of learnings after dedup */
  totalLearningsCount: number;

  /** Whether the file was updated */
  committed: boolean;

  /** Cost of haiku calls */
  costUsd: number;
}
