/**
 * Message Types for Agent0
 *
 * Covers investigation requests, botnet commands, and Slack messages
 */

// =============================================================================
// Investigation Types
// =============================================================================

export type AppContext =
  | 'live-api'
  | 'live-web'
  | 'live-os'
  | 'fanatics-live-ios'
  | 'fanatics-live-android'
  | 'sensu'
  | 'fanatics-botnet'
  | 'agentskills'
  | 'back-office'
  | 'pwcc'
  | 'infra'
  | 'agent0'
  | 'product-sync-service'
  | 'collect-web'
  | 'unified-seller-tools'
  | 'data-dbt-airflow'
  | 'umbrella'
  | 'all';

export interface InvestigationContext {
  streamId?: string;
  orderId?: string;
  userId?: string;
  userEmail?: string;
  errorMessage?: string;
  timeRange?: string;
  prNumber?: string;
  datadogQuery?: string;
  additionalInfo?: string;
  /** Memory context from QMD search - relevant past incidents/investigations */
  memoryContext?: string;
  /** Slack identity of the user who initiated this session */
  slackUserId?: string;
  slackUserName?: string;
  slackUserEmail?: string;
}

export interface InvestigationRequest {
  id: string; // UUID
  botId: string; // Bot instance identifier (for multi-bot routing)
  slackUserId: string;
  slackUserName: string;
  slackUserEmail?: string;
  slackChannel: string;
  slackThreadTs: string;
  app: AppContext;
  prompt: string;
  context?: InvestigationContext;
  createdAt: string; // ISO timestamp
  adminReleased?: boolean; // Skip daemon-side security check (admin already reviewed)
  roles?: string[]; // RBAC: user's resolved Slack group roles (e.g., ["eng", "db-access"])
}

export interface InvestigationResponseChunk {
  id: string; // Investigation ID
  botId: string; // Bot instance identifier (for multi-bot routing)
  chunk: string; // Partial response text
  chunkType?: 'text' | 'status' | 'error'; // Type of chunk (default: 'text')
  chunkIndex: number;
  isComplete: boolean;
  worktreePath?: string; // For follow-ups
  timestamp: string;
}

export interface InvestigationComplete {
  id: string;
  botId: string; // Bot instance identifier (for multi-bot routing)
  success: boolean;
  summary?: string;
  error?: string;
  duration: number; // ms
  worktreePath: string;
  timestamp: string;
}

export interface InvestigationFollowup {
  id: string; // Original investigation ID
  botId: string; // Bot instance identifier (for multi-bot routing)
  prompt: string;
  slackUserId: string;
  slackUserName?: string;
  slackUserEmail?: string;
  slackChannel?: string;
  slackThreadTs: string;
  timestamp: string;
  roles?: string[]; // RBAC: followup user's resolved Slack group roles
  // Optional metadata for special follow-up types (e.g., plan creation for code change)
  metadata?: {
    type?: 'plan_creation' | 'normal';
    proposedFix?: string;
    investigationResult?: string;  // Full investigation output for ticket/plan creation
  };
}

export interface InvestigationStatus {
  activeInvestigations: number;
  availableWorktrees: number;
  totalWorktrees: number;
  queuedRequests: number;
  uptime: number; // seconds
  timestamp: string;
}

// =============================================================================
// Botnet Command Types (matches fanatics-botnet/src/nats/types.ts)
// =============================================================================

export type BotnetCommandType =
  | 'ping'
  | 'execute-workflow'
  | 'get-status'
  | 'get-metrics'
  | 'health-check'
  | 'pause'
  | 'resume'
  | 'start-autonomous'
  | 'stop-autonomous'
  | 'get-autonomous-status'
  | 'restart-sessions'
  | 'hot-reload'
  | 'take-screenshot';

export interface BotnetRequest {
  requestId: string;
  commandType: BotnetCommandType;
  targetHosts: 'all' | number[]; // 'all' or specific host IDs
  params?: Record<string, any>;
  slackUserId: string;
  slackChannel: string;
  slackThreadTs: string;
  timestamp: string;
}

export interface BotnetResponse {
  requestId: string;
  hostId: number;
  success: boolean;
  data?: any;
  error?: string;
  timestamp: string;
}

export interface BotnetStatusSummary {
  activeHosts: number;
  totalSessions: number;
  activeSessions: number;
  autonomousBatches: number;
  lastHeartbeat: string;
}

// =============================================================================
// Slack Message Types
// =============================================================================

/**
 * File attached to a Slack message
 */
export interface SlackFile {
  id: string;
  name: string;
  mimetype: string;
  size: number;
  content?: string;      // For text files - downloaded content
  localPath?: string;    // For images - saved temp file path
}

export interface ThreadMessage {
  userId: string;
  userName?: string;
  botName?: string;
  text: string;
  ts: string;
  isBot?: boolean;
}

export interface SlackIncomingMessage {
  type: 'message' | 'app_mention' | 'reaction_added';
  userId: string;
  userName: string;
  userEmail?: string;
  channel: string;
  threadTs?: string;
  messageTs: string;
  text: string;
  mentioned?: boolean;
  files?: SlackFile[];   // Attached files (images, text files)
  threadContext?: ThreadMessage[];  // Prior messages in the thread for context
}

export interface SlackOutgoingMessage {
  channel: string;
  threadTs?: string;
  text?: string;
  blocks?: any[]; // Slack Block Kit
  replyBroadcast?: boolean;
}

export interface SlackThreadUpdate {
  threadTs: string;
  investigationId?: string;
  botnetRequestId?: string;
  text: string;
  isComplete: boolean;
}

// =============================================================================
// Command Router Types
// =============================================================================

export type CommandIntent =
  | { type: 'investigate'; app: AppContext; prompt: string; context?: InvestigationContext }
  | { type: 'botnet'; command: BotnetCommandType; params?: Record<string, any> }
  | { type: 'resume'; sessionId: string }
  | { type: 'status' }
  | { type: 'help' }
  | { type: 'ollama_benchmark'; runs: number; model?: string }
  | { type: 'admin_set_figma_token'; payload: string }
  | { type: 'validate_skills'; skillName?: string }
  | { type: 'test_skills'; skillName?: string }
  | { type: 'list_skills' }
  | { type: 'unknown'; rawText: string };

export interface ParsedSlackCommand {
  intent: CommandIntent;
  slackUserId: string;
  slackUserName: string;
  slackChannel: string;
  slackThreadTs: string;
  rawText: string;
}

// =============================================================================
// Investigation Planning State Types
// =============================================================================

export type InvestigationPlanningState =
  | 'investigating'        // Exploring the problem, answering questions
  | 'planning_discussion'  // Claude proposed fix, discussing approach
  | 'ready_to_implement';  // User approved, ready to formalize

export interface ClaudeResponseClassification {
  proposingFix: boolean;
  askingForApproval: boolean;
  summary?: string;  // Brief description if proposing fix
}

export type UserFollowupType =
  | 'agreement'   // User agrees with proposed approach ("sounds good", "yes")
  | 'approval'    // User explicitly approves implementation ("go ahead", "do it")
  | 'question'    // User asking clarifying question about the fix
  | 'abort'       // User wants to cancel ("never mind", "abort")
  | 'tangent';    // User asking about something unrelated to the proposed fix

export interface UserFollowupClassification {
  type: UserFollowupType;
  confidence: number;  // 0.0 - 1.0
}

// =============================================================================
// Context Gathering Types
// =============================================================================

export interface ContextQuestion {
  id: string;
  question: string;
  options?: string[]; // For button choices
  required: boolean;
  fieldName: keyof InvestigationContext;
}

export interface ContextGatheringState {
  investigationId: string;
  slackThreadTs: string;
  app?: AppContext;
  prompt?: string;
  context: Partial<InvestigationContext>;
  pendingQuestions: ContextQuestion[];
  isComplete: boolean;
}

// =============================================================================
// Unified Session Types (Replaces separate Investigation/Coordinator)
// =============================================================================

/**
 * Session mode - a session flows through these modes:
 * - investigating: Read-only exploration, answering questions
 * - planning: Claude proposed a fix, creating plan for approval
 * - coding: User approved, child agents working on implementation
 */
export type SessionMode = 'investigating' | 'planning' | 'coding';

export type ChildAgentStatus =
  | 'pending'           // Worktree created, agent not started
  | 'running'           // Agent actively working
  | 'completed'         // Work done, PR created
  | 'failed';           // Something went wrong

export interface LinearTicketInfo {
  id: string;                    // Linear ticket UUID
  identifier: string;            // e.g., "IRB-123"
  url: string;                   // Full URL to ticket
  title: string;
}

export interface PlanInfo {
  filePath: string;              // Path in @plans repo
  repoUrl?: string;              // GitHub URL to plan file
  summary: string;               // Brief summary for Slack
}

/**
 * Child agent info - one per repo in a coding session
 *
 * With --session-id approach: agentId IS the UUID we pass to Claude's --session-id flag.
 * This means agentId == Claude session ID (no mapping needed).
 */
export interface ChildAgentInfo {
  repo: AppContext;
  agentId: string;               // UUID used with --session-id (IS the CLI session ID)
  threadTs: string;              // Thread timestamp in #agent0-coding
  worktreePath: string;          // /repos/sessions/{repo}-{sessionId}/
  branchName: string;
  status: ChildAgentStatus;
  startedAt?: string;
  completedAt?: string;
  prUrl?: string;                // PR URL if created
  error?: string;                // Error message if failed
  provider?: string;             // CLI provider (claude, codex, etc.) for multi-model execution
  // Deprecated: claudeSessionId is no longer needed (agentId == session ID)
  claudeSessionId?: string;      // For backwards compatibility only
}

/**
 * Unified Session - replaces separate InvestigationSession and CoordinatorSession
 *
 * ID format: inv-{8-char-uuid} (e.g., inv-abc12345)
 * Same ID is used throughout the session lifecycle (investigating → planning → coding)
 */
export interface Session {
  id: string;                    // inv-{uuid} format - same ID throughout lifecycle
  botId: string;
  mode: SessionMode;

  // Slack context
  slackUserId: string;
  slackUserName: string;
  slackChannel: string;          // Original channel
  slackThreadTs: string;         // Original thread timestamp

  // Slack context for coding mode (#agent0-coding)
  codingChannel?: string;        // #agent0-coding channel ID
  codingThreadTs?: string;       // Thread in coding channel

  // Investigation context
  app: AppContext;               // Target repo/app context
  prompt: string;                // User's request
  context?: InvestigationContext;

  // Planning/Coding context (populated when mode != 'investigating')
  ticket?: LinearTicketInfo;
  plan?: PlanInfo;
  pendingPlan?: {                // Raw plan data before approval
    text: string;                // Plain markdown plan text
    title: string;               // Plan title for file header
  };

  // Plans worktree path (for isolated plan creation)
  plansWorktreePath?: string;

  // Child agents (populated when mode = 'coding')
  childAgents: ChildAgentInfo[];

  // UI state tracking
  statusMessageTs?: string;      // Status message for updates
  progressMessageTs?: string;    // Progress message for streaming
  textBuffer?: string;           // Buffer for accumulating text
  lastStatus?: string;           // Last status message (avoid duplicates)

  // Timestamps
  createdAt: string;
  approvedAt?: string;           // When plan was approved
  completedAt?: string;

  // Summary (populated when completed)
  summary?: string;
}

// =============================================================================
// CLI Provider types for multi-model support
// =============================================================================

/**
 * CLI provider type for multi-model support
 */
export type CLIProvider = 'claude' | 'codex' | 'cursor' | string;

/**
 * Stats for an implementation (files changed, lines added/removed)
 */
export interface ImplementationStats {
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

/**
 * Provider selection request - sent when user picks which implementation to keep
 */
export interface ProviderSelectionRequest {
  sessionId: string;           // Coordinator session ID
  selectedProvider: CLIProvider;
  slackUserId: string;
  timestamp: string;
}

/**
 * Parallel implementation info - one per provider in multi-model mode
 */
export interface ParallelImplementation {
  provider: CLIProvider;
  sessionId: string;             // Child agent session ID
  worktreePath: string;          // Separate worktree per provider
  branch: string;                // agent0/{ticket}-{provider}
  status: 'pending' | 'running' | 'completed' | 'failed';
  prUrl?: string;
  error?: string;
  stats?: ImplementationStats;
}

// =============================================================================
// Legacy types for backward compatibility during migration
// =============================================================================

// TODO: Remove these after migration is complete

export type CoordinatorStatus =
  | 'planning'          // Investigating and creating plan
  | 'awaiting_approval' // Plan created, waiting for user approval
  | 'executing'         // User approved, child agents working
  | 'completed'         // All child agents done
  | 'aborted';          // User or system aborted

/**
 * @deprecated Use SessionStatusUpdate instead
 */
export interface CoordinatorStatusUpdate {
  coordinatorId: string;        // Maps to sessionId
  botId: string;
  status: CoordinatorStatus;
  ticket?: LinearTicketInfo;
  plan?: PlanInfo;
  childAgents?: ChildAgentInfo[];
  summary?: string;
  prUrl?: string;
  investigationId?: string;     // Link to parent investigation
  timestamp: string;
  // Multi-model fields
  isMultiModel?: boolean;                      // True when multiple providers running in parallel
  implementations?: ParallelImplementation[];  // Parallel implementations (when isMultiModel=true)
  selectedProvider?: CLIProvider;              // User's selected provider (after comparison)
}

/**
 * @deprecated Use Session instead
 */
export interface CoordinatorSession {
  id: string;
  botId: string;
  status: CoordinatorStatus;
  slackUserId: string;
  slackUserName: string;
  slackChannel?: string;        // Made optional - use originalChannel if not set
  slackThreadTs?: string;       // Made optional - use originalThreadTs if not set
  codingChannel?: string;
  codingThreadTs?: string;
  coordinatorThreadTs?: string; // Thread in coding channel
  originalChannel?: string;     // Original channel (alias for slackChannel)
  originalThreadTs?: string;    // Original thread (alias for slackThreadTs)
  prompt: string;
  repos?: AppContext[];         // Made optional - derived from childAgents
  ticket?: LinearTicketInfo;
  plan?: PlanInfo;
  pendingPlan?: {               // Raw plan data before approval
    text: string;               // Plain markdown plan text
    title: string;              // Plan title for file header
  };
  pendingPlanPrUrl?: string;    // PR URL created during planning (for closing on abort)
  pendingTicketIdentifier?: string;  // Ticket identifier (e.g., IRB-408) from planning (for canceling on abort)
  plansWorktreePath?: string;   // Plans worktree path (for isolated plan creation)
  childAgents: ChildAgentInfo[];
  investigationId?: string;
  investigationContext?: string;
  ticketTitle?: string;           // Claude-generated ticket title
  ticketDescription?: string;     // Claude-generated ticket description
  createdAt: string;
  approvedAt?: string;
  completedAt?: string;
  summary?: string;
}

export interface CodeChangeRequest {
  id: string;                    // UUID for coordinator session
  botId: string;                 // Bot instance identifier
  slackUserId: string;
  slackUserName: string;
  slackChannel: string;          // Original channel (e.g., #engineering)
  slackThreadTs: string;         // Original thread timestamp
  prompt: string;                // User's request
  repos?: AppContext[];          // Suggested repos (from classification or explicit)
  investigationContext?: string; // Prior investigation result from same thread (if available)
  investigationId?: string;      // Link to parent investigation (if code change follows investigation)
  ticketTitle?: string;          // Claude-generated ticket title
  ticketDescription?: string;    // Claude-generated ticket description
  plansWorktreePath?: string;    // Plans worktree path (for isolated plan creation)
  createdAt: string;             // ISO timestamp
}

export interface CodeChangeApproval {
  sessionId?: string;            // Session ID (new format)
  coordinatorId?: string;        // @deprecated Alias for sessionId - use one or the other
  approved: boolean;             // true = proceed, false = abort
  slackUserId: string;
  comment?: string;              // Optional user comment
  timestamp: string;
}

export interface SessionStatusUpdate {
  sessionId: string;
  botId: string;
  mode: SessionMode;
  ticket?: LinearTicketInfo;
  plan?: PlanInfo;
  childAgents?: ChildAgentInfo[];
  summary?: string;
  prUrl?: string;  // Aggregated PR URL from child agents
  timestamp: string;
}

export interface ChildAgentUpdate {
  sessionId: string;             // Session ID (was coordinatorId)
  repo: AppContext;
  status: ChildAgentStatus;
  prUrl?: string;
  error?: string;
  timestamp: string;
}

// Streaming response from a coding agent (child agent)
export interface ChildAgentResponseChunk {
  sessionId?: string;            // Coding session ID (coding-{shortid}) for thread routing
  coordinatorId?: string;        // Coordinator session ID
  investigationId?: string;      // Link to parent investigation
  provider?: string;             // CLI provider: 'claude' | 'codex' - for multi-model thread separation
  repo: AppContext;
  botId: string;
  chunk: string;
  chunkType: 'text' | 'status' | 'error';
  chunkIndex: number;
  isComplete: boolean;
  timestamp: string;
  // Ticket info for display in first message
  ticketIdentifier?: string;     // e.g., "IRB-123"
  ticketTitle?: string;          // Short ticket title
  ticketUrl?: string;            // Full URL to ticket
  // PR URL when complete
  prUrl?: string;                // GitHub PR URL (set on completion)
}

// =============================================================================
// Memory Service Types
// =============================================================================

/**
 * Channel message notification from Slack bot to Memory service
 * Published when a message is received in a monitored channel
 */
export interface MemoryChannelMessage {
  channelId: string;
  channelName: string;
  messageTs: string;
  threadTs?: string;
  timestamp: string;
}

/**
 * Investigation complete notification from Daemon to Memory service
 * Published when an investigation finishes
 */
export interface MemoryInvestigationComplete {
  channel: string;
  threadTs: string;
  sessionId?: string;
  summary?: string;
  timestamp: string;
}

/**
 * Memory search request from Slack bot to Memory service
 */
export interface MemorySearchRequest {
  requestId: string;
  query: string;
  channel: string;
  threadTs: string;
  slackUserId: string;
  timestamp: string;
}

/**
 * Memory search response from Memory service to Slack bot
 */
export interface MemorySearchResponse {
  requestId: string;
  hasRelevantMemories: boolean;
  formattedText: string;
  resultCount: number;
  timestamp: string;
}

/**
 * Daemon memory search request (daemon -> memory service, request/reply)
 */
export interface MemoryDaemonSearchRequest {
  query: string;
  maxResults?: number;
}

/**
 * Daemon memory search response (memory service -> daemon)
 * Pre-formatted string ready for system prompt injection.
 */
export interface MemoryDaemonSearchResponse {
  memoryContext: string | null;
  resultCount: number;
  durationMs: number;
}

/**
 * Read raw Slack chat file request (daemon -> memory service)
 * Path is relative to the memory root, e.g. "slack/raw/incidents/incident-name.json"
 */
export interface MemoryReadRawRequest {
  path: string;
}

/**
 * Read raw Slack chat file response (memory service -> daemon)
 */
export interface MemoryReadRawResponse {
  content: string | null;
  error?: string;
}

/**
 * Classify a "remember X" request as directive (always-loaded) vs fact (QMD archive)
 */
export interface MemoryClassifyRequest {
  text: string;
}

export type MemoryClassifyType = 'directive' | 'user_preference' | 'fact';
export type MemoryDirectiveSection = 'Architecture' | 'People & Contacts' | 'Workflow' | 'General';

export interface MemoryClassifyResponse {
  type: MemoryClassifyType;
  section?: MemoryDirectiveSection;
  confidence: number;
  needsClarification?: boolean;
}

/**
 * Sync directives file to persistent storage (git repo)
 */
export interface MemorySyncDirectivesRequest {
  action: 'append' | 'remove' | 'read' | 'refresh';
  entry?: string;
  section?: MemoryDirectiveSection;
  user?: string;
  /** Target file: 'global' for directives.md (default), 'user' for per-user prefs */
  target?: 'global' | 'user';
  /** Slack user ID — required when target is 'user' */
  slackUserId?: string;
}

export interface MemorySyncDirectivesResponse {
  success: boolean;
  content?: string;
  error?: string;
}

/**
 * Trigger a QMD refresh (after writing to manual/)
 */
export interface MemoryRefreshRequest {
  path?: string;
}

export interface MemoryRefreshResponse {
  success: boolean;
  durationMs: number;
  error?: string;
}

/**
 * Trigger synthesis (nightly context refresh)
 */
export interface MemorySynthesisRequest {
  force?: boolean;
}

export interface MemorySynthesisDiff {
  added: string[];
  removed: string[];
  unchanged: number;
}

export interface MemorySynthesisResponse {
  success: boolean;
  tokensGenerated?: number;
  durationMs: number;
  diff?: MemorySynthesisDiff;
  slackSummaryCount?: number;
  error?: string;
}

/**
 * Trigger post-session lessons extraction
 */
export interface MemoryLessonsRequest {
  sessionId: string;
  summary: string;
}

export interface MemoryLessonsResponse {
  success: boolean;
  updated: boolean;
  lessonsAdded: number;
  durationMs: number;
  error?: string;
}

/**
 * Save a single lesson in real-time (during session, after user correction)
 */
export interface MemoryLessonSaveRequest {
  lesson: string;
  category?: string;
  sessionId?: string;
}

export interface MemoryLessonSaveResponse {
  success: boolean;
  error?: string;
}

/**
 * Context File Types — daemon-side file I/O for /root/.claude/
 * The daemon owns the filesystem; memory-service pushes updates via NATS.
 */
export type ContextFileName = 'directives.md' | 'operational-context.md' | 'lessons.md' | `user-prefs/${string}.md`;

export interface ContextFileReadRequest {
  file: ContextFileName;
}

export interface ContextFileReadResponse {
  success: boolean;
  content?: string;
  error?: string;
}

export interface ContextFileWriteRequest {
  file: ContextFileName;
  content: string;
}

export interface ContextFileWriteResponse {
  success: boolean;
  bytesWritten?: number;
  error?: string;
}

// =============================================================================
// ID Generation Utilities
// =============================================================================

/**
 * Generate an investigation session ID
 * Format: {8-char-uuid} (no prefix for backwards compatibility)
 */
export function generateInvestigationSessionId(): string {
  return crypto.randomUUID().substring(0, 8);
}

/**
 * Generate a coordinator session ID
 * Format: coord-{8-char-uuid}
 */
export function generateCoordinatorSessionId(): string {
  return `coord-${crypto.randomUUID().substring(0, 8)}`;
}

/**
 * Generate a coding session ID
 * Format: coding-{8-char-uuid}
 */
export function generateCodingSessionId(): string {
  return `coding-${crypto.randomUUID().substring(0, 8)}`;
}

/**
 * Extract the short ID from a prefixed ID
 * e.g., "coord-abc12345" -> "abc12345"
 * e.g., "coding-def67890" -> "def67890"
 */
export function extractShortId(prefixedId: string): string {
  const parts = prefixedId.split('-');
  return parts.length > 1 ? parts.slice(1).join('-') : prefixedId;
}

/**
 * Parse a worktree directory name to extract IDs
 * New format: {repo}-coding-{sessionId8}
 * Returns null if format doesn't match
 */
export function parseWorktreeName(dirName: string): {
  repo: string;
  sessionId: string;
  type: 'coding';
} | null {
  // New coding format: {repo}-coding-{sessionId8}
  const codingPattern = /^(.+)-coding-([a-f0-9]{8})$/;
  const codingMatch = dirName.match(codingPattern);
  if (codingMatch) {
    const [, repo, shortId] = codingMatch;
    return {
      repo,
      sessionId: `coding-${shortId}`,
      type: 'coding',
    };
  }

  return null;
}

/**
 * Generate a coding session worktree directory name
 * Format: {repo}-coding-{shortId}
 */
export function generateCodingWorktreeName(
  repo: string,
  sessionId: string
): string {
  const shortId = extractShortId(sessionId);
  return `${repo}-coding-${shortId}`;
}


// =============================================================================
// Scheduled Task Types
// =============================================================================

export interface ScheduledTaskDefinition {
  name: string;
  cron: string;
  timezone?: string;
  prompt: string;
  app: AppContext;
  channel: string;
  botId: string;
  model?: string;
  resultDisplay?: 'root' | 'thread';
  createdBy: string;
  createdByName: string;
  createdAt: string;
  enabled: boolean;
}

export interface ScheduledTaskTrigger {
  name: string;
  prompt: string;
  app: AppContext;
  channel: string;
  botId: string;
  model?: string;
  resultDisplay?: 'root' | 'thread';
  createdBy: string;
  createdByName: string;
  timestamp: string;
}

// =============================================================================
// Poll Watcher Types
// =============================================================================

export interface PollDefinition {
  name: string;
  sessionId: string;
  checkCommand: string;
  completionValues?: string[];        // optional fast-path: skip Sonnet when stdout matches
  resultCommand?: string;
  expectedDurationSeconds?: number;   // auto-calculates interval & maxAttempts
  intervalSeconds?: number;           // explicit override (auto-calculated from expectedDuration)
  maxAttempts?: number;               // explicit override (auto-calculated from expectedDuration)
  heartbeatEvery?: number;
  errorThreshold?: number;
  interpretEvery?: number;            // run Sonnet every N polls (default: on change + heartbeat)
  attempts?: number;
  consecutiveErrors?: number;
  lastStatus?: string;                // last raw stdout
  lastInterpretation?: string;        // last Sonnet interpretation
  promptTemplate: string;
  slackChannel: string;
  slackThreadTs: string;
  botId: string;
  app: string;
  createdAt: string;
  createdBy?: string;
}

export interface PollStatusEvent {
  pollName: string;
  sessionId: string;
  type: 'started' | 'update' | 'completed' | 'failed' | 'timeout' | 'cancelled';
  status: string;
  progress?: string;
  elapsedSeconds: number;
  expectedDurationSeconds?: number;
  slackChannel: string;
  slackThreadTs: string;
  botId: string;
  timestamp: string;
}

// =============================================================================
// Worktree Metadata Types (for .agent0.json files)
// =============================================================================

/**
 * Base metadata for all worktree types
 */
interface BaseWorktreeMetadata {
  createdAt: string;           // ISO timestamp
  lastUsedAt: string;          // ISO timestamp
}

/**
 * Coordinator reference in investigation metadata
 */
export interface CoordinatorReference {
  sessionId: string;           // Coordinator's unique session ID (coord-{uuid})
  status: 'active' | 'completed';
}

/**
 * Metadata for investigation worktrees
 */
export interface InvestigationMetadata extends BaseWorktreeMetadata {
  type: 'investigation';
  sessionId: string;           // Full UUID
  shortId: string;             // First 8 chars
  botId: string;
  slackThreadTs?: string;      // Slack thread for follow-ups
  slackChannel?: string;       // Slack channel
  slackUserId?: string;        // Slack user who initiated the investigation
  slackUserName?: string;      // Slack display name
  slackUserEmail?: string;     // Slack user email
  logFile?: string;            // Path to Claude output log
  // Original request context (for recovery after restart)
  app?: AppContext;            // Target application/repo
  prompt?: string;             // Original user prompt
  // Directives snapshot at session start (for change detection on followups)
  directivesHash?: string;     // Hash of directives.md content at session start
  // Planning state (for code change workflow)
  planningState?: 'investigating' | 'planning_discussion' | 'code_change';
  proposedFix?: string;        // Claude's proposed fix
  result?: string;             // Investigation summary/findings
  // Coordinator tracking (replaces coordinatorId)
  coordinators: CoordinatorReference[];  // All coordinators (sequential code changes)
  activeCoordinatorId: string | null;    // Currently active coordinator, if any
  // RBAC
  roles?: string[];              // User's resolved roles at session start
}

/**
 * Metadata for coordinator worktrees (plans-{shortId})
 * Coordinator operates in the same Slack thread as its parent investigation.
 */
export interface CoordinatorMetadata extends BaseWorktreeMetadata {
  type: 'coordinator';
  sessionId: string;           // Unique coordinator ID (coord-{uuid})
  shortId: string;             // First 8 chars of UUID
  parentSessionId: string;     // Parent investigation's sessionId
  status: CoordinatorStatus;
  slackUserId?: string;
  slackUserName?: string;      // For display purposes
  slackChannel: string;        // Same as investigation
  slackThreadTs: string;       // Same as investigation
  botId: string;
  approvedAt?: string;
  completedAt?: string;
  summary?: string;

  // Ticket info (matches LinearTicketInfo)
  ticket?: {
    id: string;
    identifier: string;        // e.g., IRB-123
    url: string;
    title: string;
  };

  // Plan info
  plan?: {
    prUrl?: string;            // Optional - may not have PR yet
    branch?: string;
  };
  pendingPlanPrUrl?: string;   // PR URL from planning phase (for closing on abort)
  pendingTicketIdentifier?: string;  // Ticket identifier from planning (for canceling on abort)
  pendingPlan?: {
    title: string;
    description: string;
    repos: string[];
  };

  // Child coding sessions (sessionIds, not directory names)
  childSessions: string[];     // List of coding session IDs (coding-{uuid})
}

/**
 * Metadata for coding session worktrees ({repo}-coding-{shortId})
 * Coding sessions have their own thread in #agent0-coding.
 */
export interface CodingSessionMetadata extends BaseWorktreeMetadata {
  type: 'coding';
  sessionId: string;           // Unique coding session ID (coding-{uuid})
  shortId: string;             // First 8 chars of UUID
  parentSessionId: string;     // Parent coordinator's sessionId
  provider: 'claude' | 'codex';
  providerSessionId: string;   // CLI's session ID (for --resume)
  repo: string;
  branch: string;
  status: ChildAgentStatus;
  botId?: string;              // Slack bot instance that owns this session
  slackChannel: string;        // #agent0-coding
  slackThreadTs: string;       // Coding session's thread in #agent0-coding
  // Original investigation thread context (for posting link back)
  originalChannel: string;     // Original investigation channel
  originalThreadTs: string;    // Original investigation thread
  linkPosted?: boolean;        // Whether link was posted to original thread
  prUrl?: string | null;
  prNumber?: number;
  completedAt?: string;
}

/**
 * Union type for all worktree metadata
 */
export type WorktreeMetadata = InvestigationMetadata | CoordinatorMetadata | CodingSessionMetadata;

// =============================================================================
// Replay Types
// =============================================================================

export type ReplayStartFrom = 'planning' | 'coding';
export type ReplayLevel = 'agent' | 'daemon' | 'full';

export interface ReplayRequest {
  replayId: string;           // Unique ID for this replay run
  sessionId: string;          // Session ID (inv-{uuid})
  level: ReplayLevel;         // What level of the stack to test
  startFrom: ReplayStartFrom; // Where to start the replay
  repo?: AppContext;          // If replaying just one child agent
  timestamp: string;
}

export interface ReplayResponse {
  replayId: string;
  sessionId: string;
  status: 'started' | 'completed' | 'failed';
  message?: string;
  prUrl?: string;
  error?: string;
  timestamp: string;
}

// =============================================================================
// Session Lookup Types (for Slack bot <-> Daemon communication)
// =============================================================================

/**
 * Request to look up a session by various identifiers
 */
export interface SessionLookupRequest {
  threadTs?: string;           // Look up by Slack thread timestamp
  sessionId?: string;          // Look up by session ID
  parentSessionId?: string;    // Look up coding session by parent coordinator + repo
  repo?: string;
}

/**
 * Response from session lookup
 */
export interface SessionLookupResponse {
  found: boolean;
  // From metadata (if found):
  type?: 'investigation' | 'coordinator' | 'coding';
  sessionId?: string;
  parentSessionId?: string;    // For coordinator and coding sessions
  repo?: string;               // For coding sessions
  slackThreadTs?: string;      // This session's primary Slack thread
  slackChannel?: string;
  planningState?: string;
  worktreePath?: string;
  // Coding session specific - for reconstructing thread info after restart
  originalChannel?: string;    // Original investigation channel
  originalThreadTs?: string;   // Original investigation thread
  linkPosted?: boolean;        // Whether link was posted to original thread
  // Error info
  error?: string;
}

/**
 * Request to update session metadata
 * Supports lookup by sessionId OR parentSessionId+repo (for coding sessions)
 */
export interface SessionUpdateRequest {
  sessionId?: string;
  parentSessionId?: string;    // For coding sessions: use with repo
  repo?: string;               // For coding sessions: use with parentSessionId
  provider?: CLIProvider;      // For multi-model: identify correct child agent
  updates: Partial<WorktreeMetadata>;
}

/**
 * Response from session update
 */
export interface SessionUpdateResponse {
  success: boolean;
  error?: string;
}

/**
 * Daemon ready announcement
 */
export interface DaemonReadyMessage {
  timestamp: number;
}
