/**
 * Memory System Types
 *
 * Types for the Agent0 memory management system that captures incident
 * and investigation context from Slack.
 */

// =============================================================================
// Frontmatter Types
// =============================================================================

/**
 * Base frontmatter fields shared by all memory types
 */
export interface BaseFrontmatter {
  type: 'incident' | 'investigation' | 'thread' | 'conversation';
  slack_link?: string;
}

/**
 * Person involved in an incident with their role and knowledge level
 */
export interface IncidentPerson {
  name: string;
  /** Slack user ID for @ mentions (e.g., "U12345678") */
  user_id?: string;
  role: 'reporter' | 'investigator' | 'fixer' | 'incident_commander' | 'observer' | 'stakeholder';
  knowledge_level: 'high' | 'medium' | 'low';
  /** Brief description of their contribution */
  contribution?: string;
}

/**
 * Person involved in a thread/conversation (simpler than IncidentPerson)
 */
export interface ThreadPerson {
  name: string;
  /** Slack user ID for @ mentions (e.g., "U12345678") */
  user_id?: string;
}

/**
 * Thread/conversation category for classification
 */
export type ThreadCategory =
  | 'question'
  | 'debugging'
  | 'discussion'
  | 'decision'
  | 'announcement'
  | 'feedback'
  | 'status_update'
  | 'feature_request'
  | 'product'      // Product planning, requirements, roadmap
  | 'design'       // UX/UI discussions, design decisions
  | 'process';     // Team process, workflow improvements

/**
 * Linear ticket status enrichment
 */
export interface LinearTicketStatus {
  identifier: string; // e.g., "INC-154"
  state: string; // e.g., "Done", "In Progress", "Backlog"
  state_type: 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled';
  url?: string;
  last_checked?: string; // ISO 8601 datetime
}

/**
 * Incident memory frontmatter
 */
export interface IncidentFrontmatter extends BaseFrontmatter {
  type: 'incident';
  channel: string;
  started?: string; // ISO 8601 datetime
  updated?: string; // ISO 8601 datetime
  /** @deprecated Use people_involved for richer data */
  people?: string[]; // Real names, not user IDs (kept for backwards compat)
  /** People involved with roles and knowledge levels */
  people_involved?: IncidentPerson[];
  status?: 'investigating' | 'identified' | 'monitoring' | 'resolved' | 'active' | 'unknown';
  linear_ticket?: string; // e.g., "INC-154"
  /** Enriched Linear ticket status from API */
  linear_status?: LinearTicketStatus;
  severity?: string; // e.g., "SEV-2"
  incident_commander?: string; // Real name
}

/**
 * Investigation memory frontmatter
 */
export interface InvestigationFrontmatter extends BaseFrontmatter {
  type: 'investigation';
  thread_ts: string;
  channel: string;
  date: string; // ISO 8601 date
  requested_by?: string;
}

/**
 * Thread memory frontmatter (non-incident channel threads)
 */
export interface ThreadFrontmatter extends BaseFrontmatter {
  type: 'thread';
  channel: string;
  channel_id: string;
  thread_ts: string;
  started?: string;
  updated?: string;
  message_count?: number;
  /** Thread category classification */
  category?: ThreadCategory;
  /** @deprecated Use key_people for richer data */
  people?: string[];
  /** Key people involved with user IDs for @ mentions */
  key_people?: ThreadPerson[];
}

/**
 * Conversation memory frontmatter (non-threaded conversations)
 */
export interface ConversationFrontmatter extends BaseFrontmatter {
  type: 'conversation';
  channel: string;
  channel_id: string;
  started?: string;
  updated?: string;
  message_count?: number;
  /** Conversation category classification */
  category?: ThreadCategory;
  /** @deprecated Use key_people for richer data */
  people?: string[];
  /** Key people involved with user IDs for @ mentions */
  key_people?: ThreadPerson[];
}

export type MemoryFrontmatter = IncidentFrontmatter | InvestigationFrontmatter | ThreadFrontmatter | ConversationFrontmatter;

// =============================================================================
// Parsed Memory Types
// =============================================================================

/**
 * Parsed markdown file with frontmatter
 */
export interface ParsedMemory<T extends MemoryFrontmatter = MemoryFrontmatter> {
  frontmatter: T;
  content: string;
  filePath: string;
}

/**
 * Memory search result from QMD
 */
export interface MemorySearchResult {
  filePath: string;
  score: number;
  snippet?: string;
}

/**
 * Enriched search result with parsed frontmatter
 */
export interface EnrichedMemoryResult {
  result: MemorySearchResult;
  memory: ParsedMemory;
}

// =============================================================================
// QMD Types
// =============================================================================

/**
 * QMD query options
 */
export interface QmdQueryOptions {
  query: string;
  collection?: string;
  collectionPath?: string; // Base path of the collection for resolving qmd:// URLs
  maxResults?: number;
}

/**
 * QMD query result (raw from CLI)
 * Note: QMD returns 'file' as a qmd:// URL which we transform to 'path'
 */
export interface QmdResult {
  path: string;
  score: number;
  snippet?: string;
  title?: string;
}

/**
 * Raw QMD JSON output format (before transformation)
 */
export interface QmdRawResult {
  docid: string;
  score: number;
  file: string; // qmd://collection/path format
  title?: string;
  snippet?: string;
}

// =============================================================================
// Ingester Types
// =============================================================================

/**
 * Slack message for ingestion
 */
export interface SlackMessage {
  ts: string;
  user: string;
  text: string;
  thread_ts?: string;
  reply_count?: number;
}

/**
 * Slack channel info
 */
export interface SlackChannel {
  id: string;
  name: string;
  is_member: boolean;
}

/**
 * Raw Slack thread data (stored in raw/ directory)
 */
export interface RawSlackData {
  channel: SlackChannel;
  messages: SlackMessage[];
  fetchedAt: string; // ISO 8601 datetime
}

/**
 * Incident summary from LLM
 */
export interface IncidentSummary {
  title: string;
  summary: string;
  errorPatterns?: string[];
  resolution?: string;
  keyMessages?: string[];
}

/**
 * Investigation summary from LLM
 */
export interface InvestigationSummary {
  title: string;
  question: string;
  findings: string[];
  filesExamined?: string[];
}

/**
 * Thread tracking state
 */
export interface TrackedThread {
  threadTs: string;
  channel: string;
  lastPolledAt?: string;
  createdAt: string;
}

/**
 * Ingester poll state (persisted)
 */
export interface IngesterState {
  lastPollAt?: string;
  trackedThreads: TrackedThread[];
  incidentChannelsLastMessageTs: Record<string, string>; // channel -> last ts
}

// =============================================================================
// Responder Types
// =============================================================================

/**
 * Memory response for Slack
 */
export interface MemoryResponse {
  memories: QmdResult[];
  formattedText: string;
  hasRelevantMemories: boolean;
}

// =============================================================================
// Configuration Types
// =============================================================================

/**
 * Memory system configuration
 */
export interface MemoryConfig {
  memoryPath: string;
  qmdCollectionName: string;
  pollIntervalMinutes: number;
  confidenceThreshold: number;
  maxResults: number;
  storeRaw: boolean;
  /** Glob patterns for TRUE incident channels (one summary per channel): "inc-*", "incident-*", "outage-*" */
  incidentChannelPatterns: string[];
  /** Glob patterns for channels to INCLUDE in ingestion (can be broader than incidents): "help-*", "*-feedback", etc. */
  includeChannelPatterns: string[];
  /** Channel IDs to include in ingestion, mapped to human-readable labels: { "C06D3AX4L9G": "team-marketplace" } */
  includeChannelIds: Record<string, string>;
}

/**
 * Default memory configuration
 */
export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  memoryPath: '/memory',
  qmdCollectionName: 'agent0-memory',
  pollIntervalMinutes: 30,
  confidenceThreshold: 0.5,
  maxResults: 5,
  storeRaw: true,
  // Fallback patterns if config file not deployed - real patterns in config/memory-config.json
  // incidentChannelPatterns: TRUE incidents (one summary per channel)
  incidentChannelPatterns: ['incident-*', 'inc-*', 'outage-*'],
  // includeChannelPatterns: glob patterns for channel name matching (kept for backward compat)
  includeChannelPatterns: ['incident-*', 'inc-*', 'outage-*'],
  // includeChannelIds: specific channels by ID (rename-proof) - see config/memory-config.json
  includeChannelIds: {},
};

/**
 * Convert a glob pattern to a RegExp
 * Supports * as wildcard (matches any characters)
 * Example: "inc-*" -> /^inc-.*$/i
 */
export function globToRegex(pattern: string): RegExp {
  // Escape special regex characters except *
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  // Replace * with .*
  const regexStr = escaped.replace(/\*/g, '.*');
  return new RegExp(`^${regexStr}$`, 'i');
}

/**
 * Check if a channel name matches any of the incident patterns
 */
export function matchesIncidentPattern(channelName: string, patterns: string[]): boolean {
  return patterns.some((pattern) => globToRegex(pattern).test(channelName));
}

/**
 * Check if a channel should be included for ingestion.
 * Matches by channel ID first (rename-proof), then falls back to glob pattern matching on name.
 */
export function shouldIncludeChannel(channelId: string, channelName: string, config: MemoryConfig): boolean {
  if (config.includeChannelIds[channelId]) {
    return true;
  }
  return matchesIncidentPattern(channelName, config.includeChannelPatterns);
}

/**
 * Config file structure for memory settings
 * Located at <memoryPath>/memory-config.json
 */
export interface MemoryConfigFile {
  /** Glob patterns for TRUE incident channels (one summary per channel) */
  incidentChannelPatterns?: string[];
  /** Glob patterns for channels to INCLUDE in ingestion (backfill/realtime) */
  includeChannelPatterns?: string[];
  /** Channel IDs mapped to human-readable labels (rename-proof): { "C06D3AX4L9G": "team-marketplace" } */
  includeChannels?: Record<string, string>;
}


/**
 * Load memory config file. Search order:
 *   1. MEMORY_CONFIG_PATH env var (explicit override)
 *   2. <memoryPath>/memory-config.json (legacy — inside the data repo)
 *   3. /app/config/memory-config.json (baked into the Docker image)
 */
export function loadMemoryConfigFile(memoryPath: string): MemoryConfigFile | undefined {
  // Dynamic import to avoid circular dependency - fs is only needed at runtime
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  const fs = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  const path = require('path');

  const candidates = [
    process.env.MEMORY_CONFIG_PATH,
    path.join(memoryPath, 'memory-config.json'),
    '/app/config/memory-config.json',
  ].filter(Boolean) as string[];

  for (const configPath of candidates) {
    try {
      if (fs.existsSync(configPath)) {
        const content = fs.readFileSync(configPath, 'utf-8');
        console.log(`Loaded memory config from ${configPath}`);
        return JSON.parse(content) as MemoryConfigFile;
      }
    } catch (err) {
      console.error(`Failed to load memory config file at ${configPath}:`, err);
    }
  }

  console.warn('Memory config not found in any search path - using defaults');
  return undefined;
}

/**
 * Parse channel patterns from environment variable
 * Accepts comma-separated patterns: "inc-*,incident-*,outage-*,sev1-*"
 */
function parseChannelPatterns(envValue: string | undefined, defaultPatterns: string[]): string[] {
  if (!envValue) {
    return defaultPatterns;
  }
  return envValue
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/**
 * Get memory configuration from environment variables and optional config file
 *
 * Priority (highest to lowest):
 * 1. Environment variables
 * 2. Config file (<memoryPath>/memory-config.json)
 * 3. Default values
 */
export function getMemoryConfig(): MemoryConfig {
  const memoryPath = process.env.MEMORY_PATH || DEFAULT_MEMORY_CONFIG.memoryPath;

  // Load config file if present
  const configFile = loadMemoryConfigFile(memoryPath);

  // Determine incident patterns with priority: env > config file > default
  let incidentChannelPatterns = DEFAULT_MEMORY_CONFIG.incidentChannelPatterns;
  if (process.env.MEMORY_INCIDENT_PATTERNS) {
    incidentChannelPatterns = parseChannelPatterns(process.env.MEMORY_INCIDENT_PATTERNS, DEFAULT_MEMORY_CONFIG.incidentChannelPatterns);
  } else if (configFile?.incidentChannelPatterns) {
    incidentChannelPatterns = configFile.incidentChannelPatterns;
  }

  // Determine include patterns with priority: env > config file > default (falls back to incident patterns)
  let includeChannelPatterns = DEFAULT_MEMORY_CONFIG.includeChannelPatterns;
  if (process.env.MEMORY_INCLUDE_PATTERNS) {
    includeChannelPatterns = parseChannelPatterns(process.env.MEMORY_INCLUDE_PATTERNS, DEFAULT_MEMORY_CONFIG.includeChannelPatterns);
  } else if (configFile?.includeChannelPatterns) {
    includeChannelPatterns = configFile.includeChannelPatterns;
  }

  // Load ID-based channel map (rename-proof)
  const includeChannelIds: Record<string, string> = configFile?.includeChannels ?? {};

  const channelIdCount = Object.keys(includeChannelIds).length;
  if (channelIdCount > 0) {
    console.log(`Loaded ${channelIdCount} include channels by ID`);
  }

  return {
    memoryPath,
    qmdCollectionName:
      process.env.QMD_COLLECTION_NAME || DEFAULT_MEMORY_CONFIG.qmdCollectionName,
    pollIntervalMinutes:
      parseInt(process.env.MEMORY_POLL_INTERVAL_MINUTES || '', 10) ||
      DEFAULT_MEMORY_CONFIG.pollIntervalMinutes,
    confidenceThreshold:
      parseFloat(process.env.MEMORY_CONFIDENCE_THRESHOLD || '') ||
      DEFAULT_MEMORY_CONFIG.confidenceThreshold,
    maxResults:
      parseInt(process.env.MEMORY_MAX_RESULTS || '', 10) || DEFAULT_MEMORY_CONFIG.maxResults,
    storeRaw: process.env.MEMORY_STORE_RAW !== 'false',
    incidentChannelPatterns,
    includeChannelPatterns,
    includeChannelIds,
  };
}
