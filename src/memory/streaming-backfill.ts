/**
 * Streaming Backfill
 *
 * Replays historical Slack messages through the StreamingIngester,
 * simulating real-time message flow. This ensures backfill uses
 * the exact same logic as production.
 */

import { StreamingIngester, type ChannelInfo } from './streaming-ingester';
import type { MemoryConfig, SlackMessage, SlackChannel } from './types';
import { getMemoryConfig, shouldIncludeChannel } from './types';

// =============================================================================
// Types
// =============================================================================

export interface BackfillSlackClient {
  conversations: {
    list: (options?: {
      types?: string;
      limit?: number;
      cursor?: string;
    }) => Promise<{
      ok: boolean;
      channels?: SlackChannel[];
      response_metadata?: { next_cursor?: string };
    }>;
    join: (options: { channel: string }) => Promise<{
      ok: boolean;
      channel?: SlackChannel;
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
    replies: (options: {
      channel: string;
      ts: string;
    }) => Promise<{
      ok: boolean;
      messages?: SlackMessage[];
    }>;
  };
  users?: {
    info: (options: { user: string }) => Promise<{
      ok: boolean;
      user?: { id: string; name: string; real_name?: string; profile?: { email?: string } };
    }>;
  };
}

export interface StreamingBackfillOptions {
  config?: MemoryConfig;
  slackClient: BackfillSlackClient;
  /** CLI runner for summarization (defaults to createRunner(SUMMARIZER_PROVIDER)) */
  runner?: import('../daemon/runners/types').ICLIRunner;
  /** Rate limit delay between API calls (ms) */
  rateLimitDelayMs?: number;
  /** Simulated tick interval in minutes (based on message timestamps) */
  tickIntervalMinutes?: number;
  /** Whether to join channels the bot isn't in */
  joinChannels?: boolean;
  /** Channels to include (glob patterns) */
  includeChannels?: string[];
  /** Progress callback */
  onProgress?: (progress: BackfillProgress) => void;
}

export interface BackfillProgress {
  phase: 'discovering' | 'fetching' | 'processing' | 'complete';
  channelsCurrent?: number;
  channelsTotal?: number;
  currentChannel?: string;
  messagesFetched?: number;
  memoriesCreated?: number;
  errors?: string[];
}

export interface BackfillResult {
  success: boolean;
  channelsDiscovered: number;
  channelsProcessed: number;
  messagesFetched: number;
  memoriesCreated: number;
  memoriesUpdated: number;
  ticksSimulated: number;
  errors: string[];
  durationMs: number;
}

// =============================================================================
// StreamingBackfill Class
// =============================================================================

export class StreamingBackfill {
  private config: MemoryConfig;
  private slack: BackfillSlackClient;
  private runner?: import('../daemon/runners/types').ICLIRunner;
  private rateLimitDelayMs: number;
  private tickIntervalMinutes: number;
  private joinChannels: boolean;
  private includeChannelPatterns: RegExp[];
  private onProgress?: (progress: BackfillProgress) => void;

  constructor(options: StreamingBackfillOptions) {
    this.config = options.config || getMemoryConfig();
    this.slack = options.slackClient;
    this.runner = options.runner;
    this.rateLimitDelayMs = options.rateLimitDelayMs ?? 1200;
    this.tickIntervalMinutes = options.tickIntervalMinutes ?? 60;
    this.joinChannels = options.joinChannels ?? false;
    this.onProgress = options.onProgress;

    // Convert include patterns to regex (for glob matching on channel names)
    this.includeChannelPatterns = (options.includeChannels || this.config.includeChannelPatterns || []).map(
      (pattern) => {
        const regexStr = pattern.replace(/\*/g, '.*').replace(/\?/g, '.');
        return new RegExp(`^${regexStr}$`);
      }
    );
  }

  /**
   * Run the backfill process
   */
  async run(options: {
    dryRun?: boolean;
    channels?: string[];
    since?: string;
  } = {}): Promise<BackfillResult> {
    const startTime = Date.now();
    const result: BackfillResult = {
      success: true,
      channelsDiscovered: 0,
      channelsProcessed: 0,
      messagesFetched: 0,
      memoriesCreated: 0,
      memoriesUpdated: 0,
      ticksSimulated: 0,
      errors: [],
      durationMs: 0,
    };

    try {
      // Phase 1: Discover channels
      this.reportProgress({ phase: 'discovering' });
      const channels = await this.discoverChannels(options.channels);
      result.channelsDiscovered = channels.length;

      console.log(`Discovered ${channels.length} channels to backfill`);

      if (options.dryRun) {
        console.log('\nDry run - channels that would be backfilled:');
        for (const ch of channels) {
          console.log(`  - ${ch.name} (${ch.id})`);
        }
        result.durationMs = Date.now() - startTime;
        return result;
      }

      // Phase 2: Fetch all messages from all channels
      this.reportProgress({ phase: 'fetching', channelsTotal: channels.length });
      const allMessages: Array<{ channel: ChannelInfo; message: SlackMessage; threadTs?: string }> = [];

      for (let i = 0; i < channels.length; i++) {
        const channel = channels[i];
        this.reportProgress({
          phase: 'fetching',
          channelsCurrent: i + 1,
          channelsTotal: channels.length,
          currentChannel: channel.name,
        });

        try {
          const messages = await this.fetchChannelMessages(channel, options.since);
          for (const msg of messages) {
            allMessages.push({
              channel: { id: channel.id, name: channel.name },
              message: msg,
              threadTs: msg.thread_ts,
            });
          }
          result.messagesFetched += messages.length;
          console.log(`  Fetched ${messages.length} messages from ${channel.name}`);
        } catch (err) {
          result.errors.push(`${channel.name}: ${(err as Error).message}`);
        }

        await this.sleep(this.rateLimitDelayMs);
      }

      // Sort all messages by timestamp
      allMessages.sort((a, b) => a.message.ts.localeCompare(b.message.ts));
      console.log(`\nTotal messages to replay: ${allMessages.length}`);

      // Phase 3: Replay through ingester with simulated ticks
      this.reportProgress({ phase: 'processing', messagesFetched: allMessages.length });

      const ingester = new StreamingIngester({
        config: this.config,
        slackClient: this.slack,
        runner: this.runner,
        updateQmd: true,
      });

      let lastTickTs: number | null = null;
      const tickIntervalSeconds = this.tickIntervalMinutes * 60;

      for (const item of allMessages) {
        // Add message to buffer
        ingester.onMessage(item.channel, item.message, item.threadTs);

        // Check if we should simulate a tick
        const msgTs = parseFloat(item.message.ts);
        if (lastTickTs === null) {
          lastTickTs = msgTs;
        } else if (msgTs - lastTickTs >= tickIntervalSeconds) {
          // Simulate tick
          console.log(`\nSimulating tick at ${new Date(msgTs * 1000).toISOString()}`);
          const tickResult = await ingester.tick();
          result.memoriesCreated += tickResult.memoriesCreated;
          result.memoriesUpdated += tickResult.memoriesUpdated;
          result.ticksSimulated++;
          if (tickResult.errors.length > 0) {
            result.errors.push(...tickResult.errors);
          }
          lastTickTs = msgTs;
        }
      }

      // Final tick to process remaining messages
      console.log('\nFinal tick to process remaining messages');
      const finalTickResult = await ingester.tick();
      result.memoriesCreated += finalTickResult.memoriesCreated;
      result.memoriesUpdated += finalTickResult.memoriesUpdated;
      result.ticksSimulated++;
      if (finalTickResult.errors.length > 0) {
        result.errors.push(...finalTickResult.errors);
      }

      result.channelsProcessed = channels.length;
      this.reportProgress({
        phase: 'complete',
        memoriesCreated: result.memoriesCreated,
      });
    } catch (err) {
      result.success = false;
      result.errors.push(`Backfill failed: ${(err as Error).message}`);
    }

    result.durationMs = Date.now() - startTime;
    return result;
  }

  // ===========================================================================
  // Channel Discovery
  // ===========================================================================

  private async discoverChannels(specificChannels?: string[]): Promise<SlackChannel[]> {
    const channels: SlackChannel[] = [];
    let cursor: string | undefined;

    do {
      const response = await this.slack.conversations.list({
        types: 'public_channel,private_channel',
        limit: 200,
        cursor,
      });

      if (!response.ok || !response.channels) {
        throw new Error('Failed to list channels');
      }

      for (const channel of response.channels) {
        // Filter by specific channels if provided
        if (specificChannels && specificChannels.length > 0) {
          if (!specificChannels.includes(channel.id) && !specificChannels.includes(channel.name)) {
            continue;
          }
        } else {
          // Filter by channel ID (rename-proof) or include patterns (glob)
          if (!this.matchesInclude(channel.id, channel.name)) {
            continue;
          }
        }

        // Join if needed
        if (!channel.is_member && this.joinChannels) {
          try {
            await this.slack.conversations.join({ channel: channel.id });
            channel.is_member = true;
            console.log(`Joined channel: ${channel.name}`);
            await this.sleep(this.rateLimitDelayMs);
          } catch (err) {
            console.warn(`Failed to join ${channel.name}: ${(err as Error).message}`);
            continue;
          }
        }

        if (channel.is_member) {
          channels.push(channel);
        }
      }

      cursor = response.response_metadata?.next_cursor;
      if (cursor) {
        await this.sleep(this.rateLimitDelayMs);
      }
    } while (cursor);

    return channels;
  }

  private matchesInclude(channelId: string, channelName: string): boolean {
    if (this.config.includeChannelIds[channelId]) {
      return true;
    }
    return this.includeChannelPatterns.some((pattern) => pattern.test(channelName));
  }

  // ===========================================================================
  // Message Fetching
  // ===========================================================================

  private async fetchChannelMessages(
    channel: SlackChannel,
    since?: string
  ): Promise<SlackMessage[]> {
    const messages: SlackMessage[] = [];
    let cursor: string | undefined;

    do {
      const response = await this.slack.conversations.history({
        channel: channel.id,
        oldest: since,
        limit: 200,
        cursor,
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch history for ${channel.name}`);
      }

      if (response.messages) {
        for (const msg of response.messages) {
          messages.push(msg);

          // If message has replies, fetch them
          if (msg.reply_count && msg.reply_count > 0 && msg.ts) {
            const replies = await this.fetchThreadReplies(channel.id, msg.ts);
            // Add replies (excluding the parent which is already in messages)
            for (const reply of replies) {
              if (reply.ts !== msg.ts) {
                messages.push(reply);
              }
            }
            await this.sleep(this.rateLimitDelayMs);
          }
        }
      }

      cursor = response.response_metadata?.next_cursor;
      if (cursor) {
        await this.sleep(this.rateLimitDelayMs);
      }
    } while (cursor);

    return messages;
  }

  private async fetchThreadReplies(channelId: string, threadTs: string): Promise<SlackMessage[]> {
    try {
      const response = await this.slack.conversations.replies({
        channel: channelId,
        ts: threadTs,
      });

      if (response.ok && response.messages) {
        return response.messages;
      }
    } catch (err) {
      console.warn(`Failed to fetch thread replies: ${(err as Error).message}`);
    }

    return [];
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private reportProgress(progress: BackfillProgress): void {
    if (this.onProgress) {
      this.onProgress(progress);
    }
  }
}
