/**
 * Memory Backfill Orchestrator
 *
 * Pre-populates the memory system with historical Slack data.
 * Supports full backfill, single channel, and incremental modes.
 */

import * as fs from 'fs';
import * as path from 'path';
import type {
  MemoryConfig,
  SlackChannel,
  SlackMessage,
  IncidentFrontmatter,
  RawSlackData,
} from './types';
import { getMemoryConfig, matchesIncidentPattern } from './types';
import { writeMarkdownWithFrontmatter } from './markdown';
import { qmdUpdate, qmdEmbed, isEmbedEnabled } from './qmd';
import { Summarizer, type SlackUsersClient, type ExtendedIncidentSummary } from './summarizer';
import {
  type BackfillState,
  loadBackfillState,
  saveBackfillState,
  markChannelInProgress,
  markChannelComplete,
  markChannelError,
  addChannelToTrack,
  getChannelsNeedingBackfill,
  getChannelsForIncrementalUpdate,
  getChannelLastMessageTs,
  getBackfillStats,
} from './backfill-state';

// =============================================================================
// Types
// =============================================================================

/**
 * Extended Slack client interface with pagination support
 */
export interface BackfillSlackClient {
  conversations: {
    list: (options: {
      types?: string;
      limit?: number;
      cursor?: string;
      exclude_archived?: boolean;
    }) => Promise<{
      ok: boolean;
      channels?: SlackChannel[];
      response_metadata?: { next_cursor?: string };
    }>;
    join: (options: {
      channel: string;
    }) => Promise<{
      ok: boolean;
      channel?: SlackChannel;
      error?: string;
    }>;
    history: (options: {
      channel: string;
      oldest?: string;
      latest?: string;
      limit?: number;
      cursor?: string;
    }) => Promise<{
      ok: boolean;
      messages?: SlackMessage[];
      response_metadata?: { next_cursor?: string };
    }>;
    info: (options: {
      channel: string;
    }) => Promise<{ ok: boolean; channel?: SlackChannel }>;
  };
  users: {
    info: (options: { user: string }) => Promise<{
      ok: boolean;
      user?: {
        id: string;
        name: string;
        real_name?: string;
        profile?: { email?: string };
      };
    }>;
  };
}

export interface BackfillOptions {
  config?: MemoryConfig;
  slackClient: BackfillSlackClient;
  /** CLI runner for summarization (defaults to createRunner()) */
  runner?: import('../daemon/runners/types').ICLIRunner;
  /** Rate limit delay between API calls in ms (default: 1200ms for Tier 3) */
  rateLimitDelayMs?: number;
  /** Progress callback for CLI output */
  onProgress?: (progress: BackfillProgress) => void;
}

export interface BackfillRunOptions {
  /** Only backfill a specific channel by name or ID */
  channel?: string;
  /** Only fetch messages since this timestamp */
  since?: string;
  /** Incremental mode: only update channels with new messages */
  incremental?: boolean;
  /** Dry run: discover channels but don't ingest */
  dryRun?: boolean;
  /** Auto-join matching public channels the bot isn't a member of */
  joinChannels?: boolean;
}

export interface BackfillProgress {
  phase: 'discovering' | 'backfilling' | 'indexing' | 'complete';
  currentChannel?: string;
  channelsTotal: number;
  channelsProcessed: number;
  messagesTotal: number;
  messagesProcessed: number;
  errors: number;
}

export interface BackfillResult {
  success: boolean;
  channelsDiscovered: number;
  channelsProcessed: number;
  messagesIngested: number;
  errors: string[];
}

// =============================================================================
// Constants
// =============================================================================

const DEFAULT_RATE_LIMIT_DELAY_MS = 1200; // ~50 requests/minute for Tier 3
const MESSAGES_PER_PAGE = 200;

// =============================================================================
// Helper Functions
// =============================================================================

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
}

function extractPeopleFromMessages(messages: SlackMessage[]): string[] {
  const users = new Set<string>();
  for (const msg of messages) {
    if (msg.user) {
      users.add(msg.user);
    }
  }
  return Array.from(users);
}

function buildSlackLink(channel: string, ts: string): string {
  const tsForLink = ts.replace('.', '');
  return `https://slack.com/archives/${channel}/p${tsForLink}`;
}

// =============================================================================
// Backfill Orchestrator Class
// =============================================================================

export class MemoryBackfill {
  private config: MemoryConfig;
  private slack: BackfillSlackClient;
  private summarizer: Summarizer;
  private rateLimitDelayMs: number;
  private onProgress?: (progress: BackfillProgress) => void;

  constructor(options: BackfillOptions) {
    this.config = options.config || getMemoryConfig();
    this.slack = options.slackClient;
    this.summarizer = new Summarizer({
      runner: options.runner,
      slackUsers: options.slackClient.users,
    });
    this.rateLimitDelayMs = options.rateLimitDelayMs ?? DEFAULT_RATE_LIMIT_DELAY_MS;
    this.onProgress = options.onProgress;
  }

  // ===========================================================================
  // Main Entry Points
  // ===========================================================================

  /**
   * Run backfill with the specified options
   */
  async runBackfill(options: BackfillRunOptions = {}): Promise<BackfillResult> {
    const errors: string[] = [];
    let channelsProcessed = 0;
    let messagesIngested = 0;

    // Load existing state
    let state = loadBackfillState(this.config.memoryPath);

    // Ensure directories exist
    this.ensureDirectories();

    // Phase 1: Discover channels
    this.reportProgress({
      phase: 'discovering',
      channelsTotal: 0,
      channelsProcessed: 0,
      messagesTotal: 0,
      messagesProcessed: 0,
      errors: 0,
    });

    let channelsToProcess: Array<{ id: string; name: string }> = [];

    if (options.channel) {
      // Single channel mode
      const channel = await this.findChannel(options.channel);
      if (channel) {
        channelsToProcess = [{ id: channel.id, name: channel.name }];
        state = addChannelToTrack(state, channel.id, channel.name);
      } else {
        errors.push(`Channel not found: ${options.channel}`);
      }
    } else if (options.incremental) {
      // Incremental mode: get already-backfilled channels
      const channelIds = getChannelsForIncrementalUpdate(state);
      for (const id of channelIds) {
        const channelState = state.channels[id];
        if (channelState) {
          channelsToProcess.push({ id, name: channelState.name });
        }
      }
    } else {
      // Full mode: discover all incident channels
      const discovered = await this.discoverIncidentChannels(options.joinChannels);
      for (const channel of discovered) {
        state = addChannelToTrack(state, channel.id, channel.name);
      }
      saveBackfillState(this.config.memoryPath, state);

      // Get channels needing backfill (pending or errored)
      const needingBackfill = getChannelsNeedingBackfill(state);
      channelsToProcess = needingBackfill
        .map((id) => {
          const channelState = state.channels[id];
          return channelState ? { id, name: channelState.name } : null;
        })
        .filter((c): c is { id: string; name: string } => c !== null);
    }

    const channelsDiscovered = channelsToProcess.length;

    if (options.dryRun) {
      console.log('\nDry run - channels that would be backfilled:');
      for (const channel of channelsToProcess) {
        console.log(`  - ${channel.name} (${channel.id})`);
      }
      return {
        success: true,
        channelsDiscovered,
        channelsProcessed: 0,
        messagesIngested: 0,
        errors: [],
      };
    }

    // Phase 2: Backfill each channel
    for (let i = 0; i < channelsToProcess.length; i++) {
      const channel = channelsToProcess[i];

      this.reportProgress({
        phase: 'backfilling',
        currentChannel: channel.name,
        channelsTotal: channelsToProcess.length,
        channelsProcessed: i,
        messagesTotal: 0,
        messagesProcessed: messagesIngested,
        errors: errors.length,
      });

      // Mark in progress
      state = markChannelInProgress(state, channel.id, channel.name);
      saveBackfillState(this.config.memoryPath, state);

      try {
        // Determine oldest timestamp based on mode
        let oldest: string | undefined;
        if (options.since) {
          oldest = options.since;
        } else if (options.incremental) {
          oldest = getChannelLastMessageTs(state, channel.id);
        }

        const result = await this.backfillChannel(channel.id, channel.name, oldest);

        state = markChannelComplete(state, channel.id, result.lastMessageTs, result.messageCount);
        saveBackfillState(this.config.memoryPath, state);

        channelsProcessed++;
        messagesIngested += result.messageCount;
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        errors.push(`${channel.name}: ${errorMsg}`);
        state = markChannelError(state, channel.id, errorMsg);
        saveBackfillState(this.config.memoryPath, state);
      }
    }

    // Phase 3: Update QMD index
    if (channelsProcessed > 0) {
      this.reportProgress({
        phase: 'indexing',
        channelsTotal: channelsToProcess.length,
        channelsProcessed,
        messagesTotal: messagesIngested,
        messagesProcessed: messagesIngested,
        errors: errors.length,
      });

      await this.updateIndex();
    }

    // Complete
    this.reportProgress({
      phase: 'complete',
      channelsTotal: channelsToProcess.length,
      channelsProcessed,
      messagesTotal: messagesIngested,
      messagesProcessed: messagesIngested,
      errors: errors.length,
    });

    return {
      success: errors.length === 0,
      channelsDiscovered,
      channelsProcessed,
      messagesIngested,
      errors,
    };
  }

  /**
   * Get current backfill statistics
   */
  getStats(): ReturnType<typeof getBackfillStats> {
    const state = loadBackfillState(this.config.memoryPath);
    return getBackfillStats(state);
  }

  // ===========================================================================
  // Channel Discovery
  // ===========================================================================

  /**
   * Discover all incident channels, optionally joining public channels the bot isn't a member of
   */
  async discoverIncidentChannels(joinChannels = false): Promise<SlackChannel[]> {
    const incidentChannels: SlackChannel[] = [];
    const channelsToJoin: SlackChannel[] = [];
    let cursor: string | undefined;

    do {
      const result = await this.slack.conversations.list({
        types: 'public_channel,private_channel',
        limit: 200,
        cursor,
        exclude_archived: true,
      });

      if (!result.ok || !result.channels) {
        console.error('Failed to list channels');
        break;
      }

      for (const channel of result.channels) {
        if (matchesIncidentPattern(channel.name, this.config.incidentChannelPatterns)) {
          if (channel.is_member) {
            incidentChannels.push(channel);
          } else if (joinChannels) {
            // Queue for joining (only public channels can be joined)
            channelsToJoin.push(channel);
          }
        }
      }

      cursor = result.response_metadata?.next_cursor;

      // Rate limit
      if (cursor) {
        await sleep(this.rateLimitDelayMs);
      }
    } while (cursor);

    // Join channels we're not a member of
    if (channelsToJoin.length > 0) {
      console.log(`Joining ${channelsToJoin.length} channels...`);
      for (const channel of channelsToJoin) {
        try {
          const joinResult = await this.slack.conversations.join({ channel: channel.id });
          if (joinResult.ok) {
            console.log(`  Joined: ${channel.name}`);
            incidentChannels.push({ ...channel, is_member: true });
          } else {
            console.warn(`  Failed to join ${channel.name}: ${joinResult.error}`);
          }
        } catch (err) {
          console.warn(`  Failed to join ${channel.name}: ${err}`);
        }
        await sleep(this.rateLimitDelayMs);
      }
    }

    console.log(`Discovered ${incidentChannels.length} incident channels`);
    return incidentChannels;
  }

  /**
   * Find a specific channel by name or ID
   */
  async findChannel(nameOrId: string): Promise<SlackChannel | null> {
    // Try as ID first
    try {
      const result = await this.slack.conversations.info({ channel: nameOrId });
      if (result.ok && result.channel) {
        return result.channel;
      }
    } catch {
      // Not an ID, try searching by name
    }

    // Search by name
    let cursor: string | undefined;
    do {
      const result = await this.slack.conversations.list({
        types: 'public_channel,private_channel',
        limit: 200,
        cursor,
      });

      if (!result.ok || !result.channels) {
        break;
      }

      const found = result.channels.find(
        (c) => c.name === nameOrId || c.name === nameOrId.replace(/^#/, '')
      );
      if (found) {
        return found;
      }

      cursor = result.response_metadata?.next_cursor;

      if (cursor) {
        await sleep(this.rateLimitDelayMs);
      }
    } while (cursor);

    return null;
  }

  // ===========================================================================
  // Channel Backfill
  // ===========================================================================

  /**
   * Backfill a single channel
   */
  private async backfillChannel(
    channelId: string,
    channelName: string,
    oldest?: string
  ): Promise<{ lastMessageTs: string; messageCount: number }> {
    console.log(`Backfilling channel: ${channelName} (${channelId})`);

    // Fetch all messages with pagination
    const messages = await this.fetchAllMessages(channelId, oldest);

    if (messages.length === 0) {
      console.log(`  No messages to ingest`);
      return { lastMessageTs: oldest || '0', messageCount: 0 };
    }

    // Messages come in reverse chronological order, reverse them
    messages.reverse();

    const lastMessageTs = messages[messages.length - 1].ts;
    console.log(`  Fetched ${messages.length} messages`);

    // Summarize with Claude
    const summary = await this.summarizer.summarizeIncident(messages) as ExtendedIncidentSummary;

    // Get user cache for resolving people to real names
    const userCache = this.summarizer.getUserCache();

    // Build frontmatter with real names
    const firstTs = messages[0].ts;
    const people = extractPeopleFromMessages(messages).map((userId) => {
      const user = userCache.get(userId);
      return user?.real_name || user?.name || userId;
    });

    const frontmatter: IncidentFrontmatter = {
      type: 'incident',
      channel: channelName,
      started: new Date(parseFloat(firstTs) * 1000).toISOString(),
      updated: new Date(parseFloat(lastMessageTs) * 1000).toISOString(),
      people,
      status: summary.status || (summary.resolution ? 'resolved' : 'active'),
      slack_link: buildSlackLink(channelId, firstTs),
      linear_ticket: summary.linearTicket,
      severity: summary.severity,
      incident_commander: summary.incidentCommander,
    };

    // Build rich content
    const contentParts = [`# ${summary.title}`, '', summary.summary, ''];

    // Add metadata section
    const metadata: string[] = [];
    if (summary.linearTicket) metadata.push(`**Linear Ticket:** ${summary.linearTicket}`);
    if (summary.severity) metadata.push(`**Severity:** ${summary.severity}`);
    if (summary.incidentCommander) metadata.push(`**Incident Commander:** ${summary.incidentCommander}`);
    if (summary.status) metadata.push(`**Status:** ${summary.status}`);
    if (metadata.length > 0) {
      contentParts.push(...metadata, '');
    }

    // Impact section
    if (summary.impact) {
      contentParts.push('## Impact', '', summary.impact, '');
    }

    // Root cause section
    if (summary.rootCause) {
      contentParts.push('## Root Cause', '', summary.rootCause, '');
    }

    // Timeline section
    if (summary.timeline && summary.timeline.length > 0) {
      contentParts.push('## Timeline', '');
      for (const event of summary.timeline) {
        contentParts.push(`- **${event.time}**: ${event.event}`);
      }
      contentParts.push('');
    }

    // Error patterns section
    if (summary.errorPatterns && summary.errorPatterns.length > 0) {
      contentParts.push('## Error Patterns', '');
      for (const pattern of summary.errorPatterns) {
        contentParts.push(`- \`${pattern}\``);
      }
      contentParts.push('');
    }

    // Resolution section
    if (summary.resolution) {
      contentParts.push('## Resolution', '', summary.resolution, '');
    }

    // Key messages section
    if (summary.keyMessages && summary.keyMessages.length > 0) {
      contentParts.push('## Key Messages', '');
      for (const msg of summary.keyMessages) {
        contentParts.push(`> ${msg}`, '');
      }
    }

    const content = contentParts.join('\n');

    // Write markdown file (in slack/ subdirectory)
    const filename = `${slugify(channelName)}.md`;
    const filePath = path.join(this.config.memoryPath, 'slack', 'incidents', filename);
    await writeMarkdownWithFrontmatter(filePath, frontmatter, content);
    console.log(`  Wrote: ${filePath}`);

    // Store raw JSON if configured
    if (this.config.storeRaw) {
      const rawData: RawSlackData = {
        channel: { id: channelId, name: channelName, is_member: true },
        messages,
        fetchedAt: new Date().toISOString(),
      };
      const rawPath = path.join(
        this.config.memoryPath,
        'slack',
        'raw',
        'incidents',
        `${slugify(channelName)}.json`
      );
      fs.writeFileSync(rawPath, JSON.stringify(rawData, null, 2));
    }

    return { lastMessageTs, messageCount: messages.length };
  }

  /**
   * Fetch all messages from a channel with pagination and rate limiting
   */
  private async fetchAllMessages(channelId: string, oldest?: string): Promise<SlackMessage[]> {
    const messages: SlackMessage[] = [];
    let cursor: string | undefined;

    do {
      const result = await this.slack.conversations.history({
        channel: channelId,
        oldest,
        limit: MESSAGES_PER_PAGE,
        cursor,
      });

      if (!result.ok || !result.messages) {
        break;
      }

      messages.push(...result.messages);
      cursor = result.response_metadata?.next_cursor;

      // Rate limit between paginated requests
      if (cursor) {
        await sleep(this.rateLimitDelayMs);
      }
    } while (cursor);

    return messages;
  }

  // ===========================================================================
  // Index Management
  // ===========================================================================

  /**
   * Update QMD index after backfill
   */
  private async updateIndex(): Promise<void> {
    try {
      console.log('Updating QMD index...');
      await qmdUpdate(this.config.qmdCollectionName);
      if (isEmbedEnabled()) {
        await qmdEmbed(this.config.qmdCollectionName);
      }
      console.log('Index updated successfully');
    } catch (err) {
      console.error('Failed to update QMD index:', err);
      throw err;
    }
  }

  // ===========================================================================
  // Utilities
  // ===========================================================================

  private ensureDirectories(): void {
    // All slack memories go in the slack/ subdirectory
    const dirs = [
      path.join(this.config.memoryPath, 'slack', 'incidents'),
      path.join(this.config.memoryPath, 'slack', 'investigations'),
      path.join(this.config.memoryPath, 'slack', 'raw', 'incidents'),
      path.join(this.config.memoryPath, 'slack', 'raw', 'investigations'),
    ];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
  }

  private reportProgress(progress: BackfillProgress): void {
    if (this.onProgress) {
      this.onProgress(progress);
    }
  }
}

/**
 * Create a backfill instance with the given options
 */
export function createBackfill(options: BackfillOptions): MemoryBackfill {
  return new MemoryBackfill(options);
}
