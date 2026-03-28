/**
 * Memory System - Public API
 *
 * Exports the main interfaces for the Agent0 memory management system.
 */

// Types
export * from './types';
export type { IncidentPerson, LinearTicketStatus } from './types';

// Markdown utilities
export {
  parseMarkdownWithFrontmatter,
  writeMarkdownWithFrontmatter,
  readAllMarkdownFiles,
  generateFilename,
} from './markdown';

// QMD CLI wrapper
export {
  isQmdAvailable,
  isEmbedEnabled,
  qmdQuery,
  qmdSearch,
  qmdUpdate,
  qmdEmbed,
  qmdRefresh,
  qmdEnsureCollection,
} from './qmd';

// Summarizer
export { Summarizer, createSummarizer, type OllamaClient, type SummarizerOptions } from './summarizer';

// Ingester
export { MemoryIngester, createIngester, type SlackClient, type IngesterOptions } from './ingester';

// Responder
export {
  MemoryResponder,
  createResponder,
  type SlackPostClient,
  type ResponderOptions,
} from './responder';

// Backfill
export {
  MemoryBackfill,
  createBackfill,
  type BackfillSlackClient,
  type BackfillOptions,
  type BackfillRunOptions,
  type BackfillProgress,
  type BackfillResult,
} from './backfill';

// Backfill State
export {
  type BackfillState,
  type BackfillChannelState,
  type BackfillChannelStatus,
  loadBackfillState,
  saveBackfillState,
  getBackfillStats,
  getChannelsNeedingBackfill,
  isChannelBackfilled,
} from './backfill-state';

// Streaming Ingester
export {
  StreamingIngester,
  type StreamingIngesterOptions,
  type SlackClient as StreamingSlackClient,
  type TickResult,
  type ChannelInfo,
  type CatchupOptions,
  type CatchupResult,
} from './streaming-ingester';

// Git Sync for memory persistence
export {
  GitSync,
  createMemoryGitSync,
  type GitSyncOptions,
  type GitSyncResult,
} from './git-sync';
