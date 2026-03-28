/**
 * Streaming Memory Ingester
 *
 * Unified ingester for both real-time (NATS) and backfill scenarios.
 * Messages are buffered and periodically processed into memories.
 *
 * Usage:
 *   // Production (NATS events)
 *   ingester.onMessage(channel, msg);
 *   // ... cron job every hour ...
 *   await ingester.tick();
 *
 *   // Backfill (replay historical)
 *   for (const msg of historicalMessages) {
 *     ingester.onMessage(channel, msg);
 *     if (crossedHourBoundary(lastTs, msg.ts)) {
 *       await ingester.tick();
 *     }
 *   }
 *   await ingester.tick(); // Final flush
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  MessageBuffer,
  type BufferedChannel,
  type BufferedThread,
  type ConversationCluster,
} from './buffer';
import {
  loadIngesterState,
  saveIngesterState,
  upsertIncidentRecord,
  upsertThreadRecord,
  upsertConversationRecord,
  getIncidentRecord,
  getThreadRecord,
  getConversationRecord,
  needsUpdate,
  type IngesterState,
  type MemoryRecord,
} from './ingester-state';
import { Summarizer, type ExtendedIncidentSummary } from './summarizer';
import { qmdUpdate, qmdEmbed, isEmbedEnabled } from './qmd';
import { GitSync, createMemoryGitSync } from './git-sync';
import type { MemoryConfig, SlackMessage, ThreadPerson, ThreadCategory } from './types';
import { getMemoryConfig } from './types';
import type { LinearClient } from '../linear/client';

// =============================================================================
// Types
// =============================================================================

export interface StreamingIngesterOptions {
  config?: MemoryConfig;
  slackClient?: SlackClient;
  /** CLI runner for summarization (defaults to createRunner()) */
  runner?: import('../daemon/runners/types').ICLIRunner;
  /** Linear client for enriching ticket status (optional) */
  linearClient?: LinearClient;
  /** Minimum messages to create a memory */
  minMessages?: number;
  /** Time gap (minutes) to split non-threaded conversations */
  conversationGapMinutes?: number;
  /** Whether to update QMD index after ingestion */
  updateQmd?: boolean;
  /** Git sync for persisting to remote repo (optional, auto-created if MEMORY_GIT_ENABLED) */
  gitSync?: GitSync;
}

export interface SlackClient {
  conversations: {
    list?: (options: {
      types?: string;
      limit?: number;
    }) => Promise<{
      ok: boolean;
      channels?: Array<{ id: string; name: string; is_member: boolean }>;
    }>;
    history: (options: {
      channel: string;
      oldest?: string;
      limit?: number;
    }) => Promise<{
      ok: boolean;
      messages?: SlackMessage[];
    }>;
    replies: (options: {
      channel: string;
      ts: string;
    }) => Promise<{
      ok: boolean;
      messages?: SlackMessage[];
    }>;
    info?: (options: {
      channel: string;
    }) => Promise<{
      ok: boolean;
      channel?: { id: string; name: string; is_member: boolean };
    }>;
  };
  users?: {
    info: (options: { user: string }) => Promise<{
      ok: boolean;
      user?: { id: string; name: string; real_name?: string; profile?: { email?: string } };
    }>;
  };
}

export interface TickResult {
  incidentsProcessed: number;
  threadsProcessed: number;
  conversationsProcessed: number;
  memoriesCreated: number;
  memoriesUpdated: number;
  errors: string[];
}

export interface ChannelInfo {
  id: string;
  name: string;
}

export interface CatchupOptions {
  /** Max channels to catchup (for testing) */
  maxChannels?: number;
  /** Delay between API calls (ms) - default 1200 for rate limiting */
  apiDelayMs?: number;
  /** Whether to discover new incident channels (default: true) */
  discoverNewChannels?: boolean;
}

export interface CatchupResult {
  channelsCaughtUp: number;
  threadsCaughtUp: number;
  newChannelsDiscovered: number;
  messagesFound: number;
  errors: string[];
}

/** Dirty channel tracking for NATS event handling */
interface DirtyChannel {
  id: string;
  name: string;
  markedAt: number;
}

// =============================================================================
// StreamingIngester Class
// =============================================================================

export class StreamingIngester {
  private config: MemoryConfig;
  private buffer: MessageBuffer;
  private state: IngesterState;
  private summarizer: Summarizer;
  private slackClient?: SlackClient;
  private minMessages: number;
  private conversationGapMinutes: number;
  private updateQmd: boolean;
  private gitSync?: GitSync;
  private dirtyChannels: Map<string, DirtyChannel> = new Map();

  constructor(options: StreamingIngesterOptions = {}) {
    this.config = options.config || getMemoryConfig();
    this.buffer = new MessageBuffer(this.config.incidentChannelPatterns);
    this.state = loadIngesterState(this.config.memoryPath);
    this.summarizer = new Summarizer({
      runner: options.runner,
      linearClient: options.linearClient,
    });
    this.slackClient = options.slackClient;
    this.minMessages = options.minMessages ?? 2;
    this.conversationGapMinutes = options.conversationGapMinutes ?? 30;
    this.updateQmd = options.updateQmd ?? true;

    // Git sync for persisting to remote repo
    // Use provided gitSync or auto-create if MEMORY_GIT_ENABLED is not 'false'
    this.gitSync = options.gitSync ?? createMemoryGitSync(this.config.memoryPath);

    // Set up Slack users client for user resolution
    if (options.slackClient?.users) {
      this.summarizer.setSlackUsersClient(options.slackClient.users);
    }

    // Ensure directories exist
    this.ensureDirectories();
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  /**
   * Check if a thread needs processing (no record, or has newer messages).
   * Use in backfill to skip fetching replies for threads that haven't changed.
   */
  threadNeedsUpdate(channelId: string, threadTs: string, latestReplyTs: string): boolean {
    const record = getThreadRecord(this.state, channelId, threadTs);
    return needsUpdate(record, latestReplyTs);
  }

  /**
   * Process an incoming message (from NATS or backfill replay)
   */
  onMessage(channel: ChannelInfo, message: SlackMessage, threadTs?: string): void {
    this.buffer.addMessage(channel.id, channel.name, message, threadTs);
  }

  /**
   * Process all buffered messages and create/update memories
   * Call this periodically (e.g., every hour) or after backfill segments
   */
  async tick(): Promise<TickResult> {
    const result: TickResult = {
      incidentsProcessed: 0,
      threadsProcessed: 0,
      conversationsProcessed: 0,
      memoriesCreated: 0,
      memoriesUpdated: 0,
      errors: [],
    };

    try {
      // Process incident channels
      const incidents = this.buffer.getIncidentChannels();
      for (const incident of incidents) {
        try {
          const created = await this.processIncidentChannel(incident);
          result.incidentsProcessed++;
          if (created) {
            result.memoriesCreated++;
          } else {
            result.memoriesUpdated++;
          }
        } catch (err) {
          result.errors.push(`Incident ${incident.channelName}: ${(err as Error).message}`);
        }
      }

      // Associate non-threaded messages with nearby threads
      const associations = this.buffer.associateMessagesWithThreads();
      for (const [key, messages] of associations) {
        const [channelId, threadTs] = key.split('-');
        // Add associated messages to the thread buffer
        // (This modifies the buffer in place via the association logic)
      }

      // Process threads from non-incident channels
      const threads = this.buffer.getNonIncidentThreads();
      for (const thread of threads) {
        if (thread.messages.length < this.minMessages) continue;
        try {
          const created = await this.processThread(thread);
          result.threadsProcessed++;
          if (created) {
            result.memoriesCreated++;
          } else {
            result.memoriesUpdated++;
          }
        } catch (err) {
          result.errors.push(`Thread ${thread.threadTs}: ${(err as Error).message}`);
        }
      }

      // Process non-threaded conversation clusters
      const conversations = this.buffer.getNonThreadedConversations(
        this.conversationGapMinutes,
        this.minMessages
      );
      for (const convo of conversations) {
        try {
          const created = await this.processConversation(convo);
          result.conversationsProcessed++;
          if (created) {
            result.memoriesCreated++;
          } else {
            result.memoriesUpdated++;
          }
        } catch (err) {
          result.errors.push(`Conversation ${convo.id}: ${(err as Error).message}`);
        }
      }

      // Update state
      this.state.lastTickAt = new Date().toISOString();
      saveIngesterState(this.config.memoryPath, this.state);

      // Update QMD index if configured
      if (this.updateQmd && (result.memoriesCreated > 0 || result.memoriesUpdated > 0)) {
        try {
          await qmdUpdate(this.config.qmdCollectionName);
          if (isEmbedEnabled()) {
            await qmdEmbed(this.config.qmdCollectionName);
          }
        } catch (err) {
          result.errors.push(`QMD update failed: ${(err as Error).message}`);
        }
      }

      // Commit and push to git if configured
      if (this.gitSync && (result.memoriesCreated > 0 || result.memoriesUpdated > 0)) {
        try {
          const commitMsg = `${result.memoriesCreated} created, ${result.memoriesUpdated} updated`;
          const syncResult = await this.gitSync.commitAndPush(commitMsg);
          if (!syncResult.success && syncResult.error) {
            // Log warning but don't block - git sync is best-effort
            console.warn(`[GitSync] ${syncResult.message}: ${syncResult.error}`);
          }
        } catch (err) {
          // Don't add to result.errors - git sync failures shouldn't affect ingestion success
          console.warn(`[GitSync] Failed: ${(err as Error).message}`);
        }
      }

      // Clear processed buffers
      this.buffer.clearAll();
    } catch (err) {
      result.errors.push(`Tick failed: ${(err as Error).message}`);
    }

    return result;
  }

  /**
   * Check if a channel is an incident channel
   */
  isIncidentChannel(channelName: string): boolean {
    return this.buffer.isIncidentChannel(channelName);
  }

  /**
   * Get buffer statistics
   */
  getBufferStats() {
    return this.buffer.getStats();
  }

  /**
   * Get current state
   */
  getState(): IngesterState {
    return this.state;
  }

  /**
   * Reload configuration
   */
  reloadConfig(): void {
    this.config = getMemoryConfig();
    this.buffer.setIncidentPatterns(this.config.incidentChannelPatterns || []);
  }

  // ===========================================================================
  // Catchup Methods - Recover missed messages on startup
  // ===========================================================================

  /**
   * Catch up on messages missed during downtime.
   * Call this on startup BEFORE starting NATS subscriptions.
   *
   * 1. Discovers any NEW incident channels created during downtime
   * 2. Catches up existing tracked channels/threads with new messages
   * 3. Processes all buffered messages
   */
  async catchup(options: CatchupOptions = {}): Promise<CatchupResult> {
    if (!this.slackClient) {
      return {
        channelsCaughtUp: 0,
        threadsCaughtUp: 0,
        newChannelsDiscovered: 0,
        messagesFound: 0,
        errors: ['No Slack client configured'],
      };
    }

    const result: CatchupResult = {
      channelsCaughtUp: 0,
      threadsCaughtUp: 0,
      newChannelsDiscovered: 0,
      messagesFound: 0,
      errors: [],
    };

    const apiDelay = options.apiDelayMs ?? 1200;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const discoverNew = options.discoverNewChannels !== false; // Default true

    // Step 1: Discover new incident channels created during downtime
    if (discoverNew && this.slackClient.conversations.list) {
      try {
        console.log('[Catchup] Discovering new incident channels...');
        const listResult = await this.slackClient.conversations.list({
          types: 'public_channel',
          limit: 200,
        });

        if (listResult.ok && listResult.channels) {
          for (const channel of listResult.channels) {
            // Check if this is an incident channel we don't know about
            if (
              channel.is_member &&
              this.isIncidentChannel(channel.name) &&
              !this.state.incidents[channel.id]
            ) {
              console.log(`[Catchup] Discovered new incident channel: ${channel.name}`);
              result.newChannelsDiscovered++;

              // Fetch all messages from the new channel
              try {
                const messages = await this.fetchChannelHistory(channel.id);
                if (messages.length > 0) {
                  for (const msg of messages) {
                    this.onMessage({ id: channel.id, name: channel.name }, msg);
                  }
                  result.messagesFound += messages.length;
                }
                await sleep(apiDelay);
              } catch (err) {
                result.errors.push(`New channel ${channel.name}: ${(err as Error).message}`);
              }
            }
          }
        }
        await sleep(apiDelay);
      } catch (err) {
        result.errors.push(`Channel discovery: ${(err as Error).message}`);
      }
    }

    // Step 2: Catch up existing incident channels
    const incidentRecords = Object.values(this.state.incidents);
    const channelsToProcess = options.maxChannels
      ? incidentRecords.slice(0, options.maxChannels)
      : incidentRecords;

    for (const record of channelsToProcess) {
      try {
        const messages = await this.fetchMessagesSince(record.channelId, record.lastMessageTs);
        if (messages.length > 0) {
          console.log(
            `[Catchup] Found ${messages.length} new messages in ${record.channelName}`
          );
          for (const msg of messages) {
            this.onMessage({ id: record.channelId, name: record.channelName }, msg);
          }
          result.messagesFound += messages.length;
        }
        result.channelsCaughtUp++;
        await sleep(apiDelay);
      } catch (err) {
        result.errors.push(`Channel ${record.channelName}: ${(err as Error).message}`);
      }
    }

    // Step 3: Catch up threads
    const threadRecords = Object.values(this.state.threads);
    const threadsToProcess = options.maxChannels
      ? threadRecords.slice(0, options.maxChannels)
      : threadRecords;

    for (const record of threadsToProcess) {
      if (!record.threadTs) continue;
      try {
        const messages = await this.fetchThreadSince(
          record.channelId,
          record.threadTs,
          record.lastMessageTs
        );
        if (messages.length > 0) {
          console.log(
            `[Catchup] Found ${messages.length} new messages in thread ${record.channelName}/${record.threadTs}`
          );
          for (const msg of messages) {
            this.onMessage(
              { id: record.channelId, name: record.channelName },
              msg,
              record.threadTs
            );
          }
          result.messagesFound += messages.length;
        }
        result.threadsCaughtUp++;
        await sleep(apiDelay);
      } catch (err) {
        result.errors.push(`Thread ${record.threadTs}: ${(err as Error).message}`);
      }
    }

    // Step 4: Process all buffered messages
    if (result.messagesFound > 0) {
      console.log(`[Catchup] Processing ${result.messagesFound} missed messages...`);
      await this.tick();
    }

    return result;
  }

  /**
   * Fetch messages from a channel since a given timestamp
   */
  private async fetchMessagesSince(channelId: string, since: string): Promise<SlackMessage[]> {
    if (!this.slackClient) return [];

    const result = await this.slackClient.conversations.history({
      channel: channelId,
      oldest: since,
      limit: 1000,
    });

    if (!result.ok || !result.messages) return [];

    // Filter out the message at `since` (already processed) and sort
    return result.messages.filter((m) => m.ts > since).sort((a, b) => a.ts.localeCompare(b.ts));
  }

  /**
   * Fetch thread replies since a given timestamp
   */
  private async fetchThreadSince(
    channelId: string,
    threadTs: string,
    since: string
  ): Promise<SlackMessage[]> {
    if (!this.slackClient) return [];

    const result = await this.slackClient.conversations.replies({
      channel: channelId,
      ts: threadTs,
    });

    if (!result.ok || !result.messages) return [];

    // Filter to only messages newer than `since` and sort
    return result.messages.filter((m) => m.ts > since).sort((a, b) => a.ts.localeCompare(b.ts));
  }

  // ===========================================================================
  // Dirty Channel Tracking - For NATS event handling
  // ===========================================================================

  /**
   * Mark a channel as dirty (has new messages to fetch).
   * Call this when receiving a NATS event that only contains channel metadata.
   */
  markChannelDirty(channelId: string, channelName: string): void {
    this.dirtyChannels.set(channelId, {
      id: channelId,
      name: channelName,
      markedAt: Date.now(),
    });
  }

  /**
   * Get count of dirty channels
   */
  getDirtyChannelCount(): number {
    return this.dirtyChannels.size;
  }

  /**
   * Fetch messages from all dirty channels and process them.
   * This is the main method to call periodically (e.g., every 5 minutes).
   */
  async fetchAndProcessDirtyChannels(): Promise<TickResult> {
    if (!this.slackClient || this.dirtyChannels.size === 0) {
      return {
        incidentsProcessed: 0,
        threadsProcessed: 0,
        conversationsProcessed: 0,
        memoriesCreated: 0,
        memoriesUpdated: 0,
        errors: [],
      };
    }

    const apiDelay = 1200;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // Copy and clear dirty channels
    const channelsToProcess = Array.from(this.dirtyChannels.values());
    this.dirtyChannels.clear();

    let messagesFetched = 0;

    for (const channel of channelsToProcess) {
      try {
        // Get last processed timestamp from state, or fetch all if new channel
        const existingRecord = this.state.incidents[channel.id];
        const since = existingRecord?.lastMessageTs;

        const messages = since
          ? await this.fetchMessagesSince(channel.id, since)
          : await this.fetchChannelHistory(channel.id);

        if (messages.length > 0) {
          for (const msg of messages) {
            this.onMessage({ id: channel.id, name: channel.name }, msg);
          }
          messagesFetched += messages.length;
        }
        await sleep(apiDelay);
      } catch (err) {
        console.warn(`[DirtyChannels] Failed to fetch ${channel.name}: ${(err as Error).message}`);
        // Re-mark as dirty so we retry next time
        this.dirtyChannels.set(channel.id, channel);
      }
    }

    // Process buffered messages
    if (messagesFetched > 0) {
      console.log(`[DirtyChannels] Fetched ${messagesFetched} messages, running tick...`);
      return this.tick();
    }

    return {
      incidentsProcessed: 0,
      threadsProcessed: 0,
      conversationsProcessed: 0,
      memoriesCreated: 0,
      memoriesUpdated: 0,
      errors: [],
    };
  }

  /**
   * Process an investigation thread immediately.
   * Call this when an investigation (agent0 session) completes.
   * Returns the file path if a memory was created/updated, null otherwise.
   */
  async processInvestigation(channelId: string, channelName: string, threadTs: string): Promise<string | null> {
    if (!this.slackClient) {
      console.warn('[Ingester] No Slack client, cannot process investigation');
      return null;
    }

    try {
      // Fetch thread messages
      const result = await this.slackClient.conversations.replies({
        channel: channelId,
        ts: threadTs,
      });

      if (!result.ok || !result.messages || result.messages.length === 0) {
        console.warn(`[Ingester] No messages found for thread ${threadTs}`);
        return null;
      }

      const messages = result.messages.sort((a, b) => a.ts.localeCompare(b.ts));

      // Buffer the messages as a thread
      for (const msg of messages) {
        this.onMessage({ id: channelId, name: channelName }, msg, threadTs);
      }

      // Process immediately
      const tickResult = await this.tick();

      if (tickResult.threadsProcessed > 0) {
        // Find the file path from state
        const key = `${channelId}-${threadTs}`;
        const record = this.state.threads[key];
        return record ? record.filePath : null;
      }

      return null;
    } catch (err) {
      console.error(`[Ingester] Failed to process investigation: ${(err as Error).message}`);
      return null;
    }
  }

  // ===========================================================================
  // Processing Methods
  // ===========================================================================

  private async processIncidentChannel(channel: BufferedChannel): Promise<boolean> {
    const messages = this.sortMessages(channel.messages);
    if (messages.length === 0) return false;

    const lastMessageTs = messages[messages.length - 1].ts;
    const existingRecord = getIncidentRecord(this.state, channel.channelId);

    // Check if we need to update
    if (!needsUpdate(existingRecord, lastMessageTs)) {
      return false; // No new messages
    }

    // If updating, we need to fetch ALL messages to re-summarize
    // (For backfill this is already done, for real-time we may need to fetch)
    let allMessages = messages;
    if (existingRecord && this.slackClient) {
      // Fetch full history to re-summarize
      allMessages = await this.fetchChannelHistory(channel.channelId);
    }

    console.log(`  Processing incident: ${channel.channelName} (${allMessages.length} messages)`);

    // Summarize
    const summary = await this.summarizer.summarizeIncident(allMessages);

    // Generate markdown
    const markdown = this.generateIncidentMarkdown(channel, allMessages, summary);

    // Write file
    const record = upsertIncidentRecord(
      this.state,
      channel.channelId,
      channel.channelName,
      lastMessageTs,
      allMessages.length
    );

    const filePath = path.join(this.config.memoryPath, record.filePath);
    this.ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, markdown);

    // Store raw if configured
    if (this.config.storeRaw) {
      this.storeRaw('incidents', channel.channelName, allMessages, channel.channelId, channel.channelName);
    }

    return !existingRecord; // Return true if created, false if updated
  }

  private async processThread(thread: BufferedThread): Promise<boolean> {
    const messages = this.sortMessages(thread.messages);
    if (messages.length === 0) return false;

    const lastMessageTs = messages[messages.length - 1].ts;
    const existingRecord = getThreadRecord(this.state, thread.channelId, thread.threadTs);

    // Check if we need to update
    if (!needsUpdate(existingRecord, lastMessageTs)) {
      return false;
    }

    // If updating, fetch full thread
    let allMessages = messages;
    if (existingRecord && this.slackClient) {
      allMessages = await this.fetchThreadReplies(thread.channelId, thread.threadTs);
    }

    console.log(`  Processing thread: ${thread.channelName}/${thread.threadTs} (${allMessages.length} messages)`);

    // Summarize
    const summary = await this.summarizer.summarizeThread(allMessages, thread.channelName);

    // Check if LLM says to skip this thread (low value)
    if (summary.skip) {
      console.log(`  Skipping low-value thread: ${summary.skipReason}`);
      // Save a skipped record so we don't re-summarize on next run
      upsertThreadRecord(
        this.state,
        thread.channelId,
        thread.channelName,
        thread.threadTs,
        lastMessageTs,
        allMessages.length,
        summary.skipReason
      );
      const skippedKey = `${thread.channelId}-${thread.threadTs}`;
      if (this.state.threads[skippedKey]) {
        this.state.threads[skippedKey].skipped = true;
      }
      return false;
    }

    // Generate markdown
    const markdown = this.generateThreadMarkdown(thread, allMessages, summary);

    // Write file (pass title for filename generation)
    const record = upsertThreadRecord(
      this.state,
      thread.channelId,
      thread.channelName,
      thread.threadTs,
      lastMessageTs,
      allMessages.length,
      summary.title
    );

    const filePath = path.join(this.config.memoryPath, record.filePath);
    this.ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, markdown);

    // Store raw if configured
    if (this.config.storeRaw) {
      this.storeRaw(`channels/${thread.channelName}`, thread.threadTs, allMessages, thread.channelId, thread.channelName, thread.threadTs);
    }

    return !existingRecord;
  }

  private async processConversation(convo: ConversationCluster): Promise<boolean> {
    const messages = this.sortMessages(convo.messages);
    if (messages.length === 0) return false;

    const lastMessageTs = messages[messages.length - 1].ts;
    const existingRecord = getConversationRecord(this.state, convo.id);

    if (!needsUpdate(existingRecord, lastMessageTs)) {
      return false;
    }

    console.log(`  Processing conversation: ${convo.channelName} (${messages.length} messages)`);

    // Summarize
    const summary = await this.summarizer.summarizeThread(messages, convo.channelName);

    // Check if LLM says to skip this conversation (low value)
    if (summary.skip) {
      console.log(`  Skipping low-value conversation: ${summary.skipReason}`);
      upsertConversationRecord(
        this.state,
        convo.id,
        convo.channelId,
        convo.channelName,
        lastMessageTs,
        messages.length,
        summary.skipReason
      );
      if (this.state.conversations[convo.id]) {
        this.state.conversations[convo.id].skipped = true;
      }
      return false;
    }

    // Generate markdown
    const markdown = this.generateConversationMarkdown(convo, messages, summary);

    // Write file (pass title for filename generation)
    const record = upsertConversationRecord(
      this.state,
      convo.id,
      convo.channelId,
      convo.channelName,
      lastMessageTs,
      messages.length,
      summary.title
    );

    const filePath = path.join(this.config.memoryPath, record.filePath);
    this.ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, markdown);

    // Store raw if configured
    if (this.config.storeRaw) {
      this.storeRaw(`conversations/${convo.channelName}`, convo.id, messages, convo.channelId, convo.channelName);
    }

    return true; // Conversations are always new (clustered fresh each tick)
  }

  // ===========================================================================
  // Markdown Generation
  // ===========================================================================

  private generateIncidentMarkdown(
    channel: BufferedChannel,
    messages: SlackMessage[],
    summary: ExtendedIncidentSummary
  ): string {
    const slackLink = `https://slack.com/archives/${channel.channelId}`;
    const people = this.extractPeople(messages);
    const lastMessageTs = messages[messages.length - 1]?.ts;
    const lastActivityDate = this.tsToIso(lastMessageTs);

    // Check if incident is stale (no activity in 30+ days)
    const STALE_THRESHOLD_DAYS = 30;
    const lastActivityTime = lastMessageTs ? parseFloat(lastMessageTs) * 1000 : Date.now();
    const daysSinceLastActivity = (Date.now() - lastActivityTime) / (1000 * 60 * 60 * 24);
    const isStale = daysSinceLastActivity > STALE_THRESHOLD_DAYS;

    // Format date for last activity (absolute date, not relative)
    const lastActivityDisplayDate = lastActivityDate ? lastActivityDate.split('T')[0] : 'unknown';

    // Raw file path (if storeRaw is enabled)
    const rawFile = this.config.storeRaw ? `slack/raw/incidents/${channel.channelName}.json` : undefined;

    let md = `---
type: incident
channel: ${channel.channelName}
channel_id: ${channel.channelId}
slack_link: ${slackLink}
started: ${this.tsToIso(messages[0]?.ts)}
updated: ${lastActivityDate}
message_count: ${messages.length}
people: [${people.map((p) => `"${p}"`).join(', ')}]
`;
    if (rawFile) md += `raw_file: ${rawFile}\n`;

    if (summary.linearTicket) md += `linear_ticket: ${summary.linearTicket}\n`;
    if (summary.linearStatus) {
      md += `linear_state: ${summary.linearStatus.state}\n`;
      md += `linear_state_type: ${summary.linearStatus.state_type}\n`;
      if (summary.linearStatus.url) md += `linear_url: ${summary.linearStatus.url}\n`;
    }
    if (summary.severity) md += `severity: ${summary.severity}\n`;
    if (summary.incidentCommander) md += `incident_commander: "${summary.incidentCommander}"\n`;
    if (summary.status) md += `status: ${summary.status}\n`;
    if (isStale) {
      md += `possibly_stale: true\n`;
      md += `days_since_activity: ${Math.floor(daysSinceLastActivity)}\n`;
    }
    if (summary.peopleInvolved && summary.peopleInvolved.length > 0) {
      md += `people_involved:\n`;
      for (const person of summary.peopleInvolved) {
        md += `  - name: "${person.name}"\n`;
        md += `    role: ${person.role}\n`;
        md += `    knowledge_level: ${person.knowledge_level}\n`;
        if (person.contribution) md += `    contribution: "${person.contribution}"\n`;
      }
    }

    md += `---

# ${summary.title}

`;

    // Add prominent status section at top for QMD reranker visibility
    const statusEmoji = summary.status === 'resolved' ? '🟢' :
                        summary.status === 'monitoring' ? '🟡' :
                        summary.status === 'identified' ? '🟠' : '🔴';
    const statusText = summary.status ? summary.status.toUpperCase() : 'UNKNOWN';

    md += `**Status: ${statusEmoji} ${statusText}**`;

    if (summary.linearTicket) {
      const linearStateText = summary.linearStatus
        ? ` (${summary.linearStatus.state})`
        : '';
      const linearUrl = summary.linearStatus?.url
        ? `[${summary.linearTicket}](${summary.linearStatus.url})`
        : summary.linearTicket;
      md += ` | **Linear:** ${linearUrl}${linearStateText}`;
    }

    md += ` | **Last Activity:** ${lastActivityDisplayDate}`;

    if (isStale) {
      md += ` ⚠️ POSSIBLY STALE`;
    }

    md += `\n\n## Summary

${summary.summary}
`;

    // Add People & Expertise section if we have role information
    if (summary.peopleInvolved && summary.peopleInvolved.length > 0) {
      md += `\n## People & Expertise\n\n`;
      md += `*Who to contact for more information about this incident:*\n\n`;

      // Group by role and sort by knowledge level
      const highKnowledge = summary.peopleInvolved.filter(p => p.knowledge_level === 'high');
      const mediumKnowledge = summary.peopleInvolved.filter(p => p.knowledge_level === 'medium');

      if (highKnowledge.length > 0) {
        md += `**Primary contacts (high knowledge):**\n`;
        for (const person of highKnowledge) {
          const roleLabel = person.role.replace('_', ' ');
          md += `- **@${person.name}** - ${roleLabel}`;
          if (person.contribution) md += ` - ${person.contribution}`;
          md += `\n`;
        }
        md += `\n`;
      }

      if (mediumKnowledge.length > 0) {
        md += `**Secondary contacts (medium knowledge):**\n`;
        for (const person of mediumKnowledge) {
          const roleLabel = person.role.replace('_', ' ');
          md += `- @${person.name} - ${roleLabel}`;
          if (person.contribution) md += ` - ${person.contribution}`;
          md += `\n`;
        }
        md += `\n`;
      }
    }

    if (summary.impact) {
      md += `
## Impact

${summary.impact}
`;
    }

    if (summary.rootCause) {
      md += `
## Root Cause

${summary.rootCause}
`;
    }

    if (summary.errorPatterns && summary.errorPatterns.length > 0) {
      md += `
## Error Patterns

${summary.errorPatterns.map((e) => `- \`${e}\``).join('\n')}
`;
    }

    if (summary.resolution) {
      md += `
## Resolution

${summary.resolution}
`;
    }

    if (summary.timeline && summary.timeline.length > 0) {
      md += `
## Timeline

${summary.timeline.map((t) => `- **${t.time}**: ${t.event}`).join('\n')}
`;
    }

    if (summary.keyMessages && summary.keyMessages.length > 0) {
      md += `
## Key Messages

${summary.keyMessages.map((m) => `> ${m}`).join('\n\n')}
`;
    }

    return md;
  }

  private generateThreadMarkdown(
    thread: BufferedThread,
    messages: SlackMessage[],
    summary: {
      title: string;
      summary: string;
      topic: string;
      keyPoints: string[];
      people: string[];
      keyPeople?: ThreadPerson[];
      category?: ThreadCategory;
      actionItems: string[];
      keyMessages: string[];
    }
  ): string {
    const slackLink = `https://slack.com/archives/${thread.channelId}/p${thread.threadTs.replace('.', '')}`;
    const people = this.extractPeople(messages);

    // Raw file path (if storeRaw is enabled)
    const rawFile = this.config.storeRaw ? `slack/raw/channels/${thread.channelName}/${thread.threadTs}.json` : undefined;
    const rawFileLine = rawFile ? `\nraw_file: ${rawFile}` : '';

    // Format key_people for YAML
    const keyPeopleYaml = summary.keyPeople && summary.keyPeople.length > 0
      ? `\nkey_people:\n${summary.keyPeople.map(p =>
          `  - name: "${p.name}"${p.user_id ? `\n    user_id: "${p.user_id}"` : ''}`
        ).join('\n')}`
      : '';

    // Category line (if present)
    const categoryLine = summary.category ? `\ncategory: ${summary.category}` : '';

    let md = `---
type: thread
channel: ${thread.channelName}
channel_id: ${thread.channelId}
thread_ts: "${thread.threadTs}"
slack_link: ${slackLink}${rawFileLine}
started: ${this.tsToIso(messages[0]?.ts)}
updated: ${this.tsToIso(messages[messages.length - 1]?.ts)}
message_count: ${messages.length}${categoryLine}
people: [${people.map((p) => `"${p}"`).join(', ')}]${keyPeopleYaml}
---

# ${summary.title}

## Summary

${summary.summary}
`;

    if (summary.topic) {
      md += `
## Topic

${summary.topic}
`;
    }

    if (summary.keyPoints && summary.keyPoints.length > 0) {
      md += `
## Key Points

${summary.keyPoints.map((p) => `- ${p}`).join('\n')}
`;
    }

    if (summary.actionItems && summary.actionItems.length > 0) {
      md += `
## Action Items

${summary.actionItems.map((a) => `- [ ] ${a}`).join('\n')}
`;
    }

    if (summary.keyMessages && summary.keyMessages.length > 0) {
      md += `
## Key Messages

${summary.keyMessages.map((m) => `> ${m}`).join('\n\n')}
`;
    }

    return md;
  }

  private generateConversationMarkdown(
    convo: ConversationCluster,
    messages: SlackMessage[],
    summary: {
      title: string;
      summary: string;
      topic: string;
      keyPoints: string[];
      people: string[];
      keyPeople?: ThreadPerson[];
      category?: ThreadCategory;
      actionItems: string[];
      keyMessages: string[];
    }
  ): string {
    const people = this.extractPeople(messages);

    // Raw file path (if storeRaw is enabled)
    const rawFile = this.config.storeRaw ? `slack/raw/conversations/${convo.channelName}/${convo.id}.json` : undefined;
    const rawFileLine = rawFile ? `\nraw_file: ${rawFile}` : '';

    // Format key_people for YAML
    const keyPeopleYaml = summary.keyPeople && summary.keyPeople.length > 0
      ? `\nkey_people:\n${summary.keyPeople.map(p =>
          `  - name: "${p.name}"${p.user_id ? `\n    user_id: "${p.user_id}"` : ''}`
        ).join('\n')}`
      : '';

    // Category line (if present)
    const categoryLine = summary.category ? `\ncategory: ${summary.category}` : '';

    let md = `---
type: conversation
channel: ${convo.channelName}
channel_id: ${convo.channelId}
cluster_id: "${convo.id}"${rawFileLine}
started: ${this.tsToIso(convo.startTs)}
ended: ${this.tsToIso(convo.endTs)}
message_count: ${messages.length}${categoryLine}
people: [${people.map((p) => `"${p}"`).join(', ')}]${keyPeopleYaml}
---

# ${summary.title}

## Summary

${summary.summary}
`;

    if (summary.keyPoints && summary.keyPoints.length > 0) {
      md += `
## Key Points

${summary.keyPoints.map((p) => `- ${p}`).join('\n')}
`;
    }

    if (summary.keyMessages && summary.keyMessages.length > 0) {
      md += `
## Key Messages

${summary.keyMessages.map((m) => `> ${m}`).join('\n\n')}
`;
    }

    return md;
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  private sortMessages(messages: SlackMessage[]): SlackMessage[] {
    return [...messages].sort((a, b) => a.ts.localeCompare(b.ts));
  }

  private extractPeople(messages: SlackMessage[]): string[] {
    const users = new Set<string>();
    for (const msg of messages) {
      if (msg.user) users.add(msg.user);
    }
    // Get resolved names from summarizer cache
    const cache = this.summarizer.getUserCache();
    return Array.from(users).map((id) => {
      const info = cache.get(id);
      return info?.real_name || info?.name || id;
    });
  }

  private tsToIso(ts?: string): string {
    if (!ts) return new Date().toISOString();
    return new Date(parseFloat(ts) * 1000).toISOString();
  }

  private ensureDirectories(): void {
    // All slack memories go in the slack/ subdirectory
    // This allows future memory sources (git, linear) to use their own subdirectories
    const dirs = [
      path.join(this.config.memoryPath, 'slack', 'incidents'),
      path.join(this.config.memoryPath, 'slack', 'channels'),
      path.join(this.config.memoryPath, 'slack', 'conversations'),
      path.join(this.config.memoryPath, 'slack', 'raw', 'incidents'),
      path.join(this.config.memoryPath, 'slack', 'raw', 'channels'),
      path.join(this.config.memoryPath, 'slack', 'raw', 'conversations'),
    ];

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
  }

  private ensureDir(dir: string): void {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private storeRaw(
    type: string,
    name: string,
    messages: SlackMessage[],
    channelId: string,
    channelName: string,
    threadTs?: string
  ): string {
    const rawPath = path.join(this.config.memoryPath, 'slack', 'raw', type, `${name}.json`);
    this.ensureDir(path.dirname(rawPath));

    // Build Slack link for the thread/channel
    const baseLink = threadTs
      ? `https://slack.com/archives/${channelId}/p${threadTs.replace('.', '')}`
      : `https://slack.com/archives/${channelId}`;

    // Enrich messages with Slack links
    const enrichedMessages = messages.map((msg) => ({
      ...msg,
      slack_link: `https://slack.com/archives/${channelId}/p${msg.ts.replace('.', '')}`,
    }));

    const rawData = {
      channel_id: channelId,
      channel_name: channelName,
      thread_ts: threadTs,
      slack_link: baseLink,
      fetched_at: new Date().toISOString(),
      message_count: messages.length,
      messages: enrichedMessages,
    };

    fs.writeFileSync(rawPath, JSON.stringify(rawData, null, 2));

    // Return relative path for reference in markdown
    return `slack/raw/${type}/${name}.json`;
  }

  private async fetchChannelHistory(channelId: string): Promise<SlackMessage[]> {
    if (!this.slackClient) return [];

    const messages: SlackMessage[] = [];
    try {
      const result = await this.slackClient.conversations.history({
        channel: channelId,
        limit: 1000,
      });
      if (result.ok && result.messages) {
        messages.push(...result.messages);
      }
    } catch (err) {
      console.warn(`Failed to fetch channel history: ${(err as Error).message}`);
    }

    return messages.sort((a, b) => a.ts.localeCompare(b.ts));
  }

  private async fetchThreadReplies(channelId: string, threadTs: string): Promise<SlackMessage[]> {
    if (!this.slackClient) return [];

    try {
      const result = await this.slackClient.conversations.replies({
        channel: channelId,
        ts: threadTs,
      });
      if (result.ok && result.messages) {
        return result.messages.sort((a, b) => a.ts.localeCompare(b.ts));
      }
    } catch (err) {
      console.warn(`Failed to fetch thread replies: ${(err as Error).message}`);
    }

    return [];
  }
}
