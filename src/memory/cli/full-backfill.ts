#!/usr/bin/env npx ts-node
/**
 * Full Backfill CLI
 *
 * Simplified backfill that processes incident channels in one pass
 * (no time-based chunking) and regular channels thread-by-thread.
 *
 * Usage:
 *   npx ts-node src/memory/cli/full-backfill.ts [options]
 *
 * Options:
 *   --dry-run           Discover channels but don't ingest
 *   --channel <name>    Backfill specific channel(s), comma-separated
 *   --join              Join channels the bot isn't a member of
 *   --no-git            Disable git sync (for testing)
 *   --memory-path <p>   Override memory path (default: from config or /memory)
 *   --include-archived  Include archived channels (bot must have been a member)
 */

import 'dotenv/config';
import { WebClient } from '@slack/web-api';
import { StreamingIngester, type ChannelInfo } from '../streaming-ingester';
import { GitSync } from '../git-sync';
import { getMemoryConfig, matchesIncidentPattern, shouldIncludeChannel, type MemoryConfig, type SlackMessage, type SlackChannel } from '../types';
import { getLinearClient, type LinearClient } from '../../linear/client';

// =============================================================================
// Types
// =============================================================================

interface BackfillResult {
  channelsDiscovered: number;
  channelsProcessed: number;
  incidentChannels: number;
  regularChannels: number;
  messagesFetched: number;
  memoriesCreated: number;
  memoriesUpdated: number;
  errors: string[];
  durationMs: number;
}

// =============================================================================
// Main
// =============================================================================

async function main() {
  const args = process.argv.slice(2);

  // Parse arguments
  const dryRun = args.includes('--dry-run');
  const joinChannels = args.includes('--join');
  const noGit = args.includes('--no-git');
  const includeArchived = args.includes('--include-archived');

  const channelIndex = args.indexOf('--channel');
  const specificChannels = channelIndex >= 0 ? args[channelIndex + 1]?.split(',') : undefined;

  const memoryPathIndex = args.indexOf('--memory-path');
  const memoryPathOverride = memoryPathIndex >= 0 ? args[memoryPathIndex + 1] : undefined;

  // Check for required environment variables
  const slackToken = process.env.SLACK_BOT_TOKEN;
  if (!slackToken) {
    console.error('Error: SLACK_BOT_TOKEN environment variable is required');
    process.exit(1);
  }

  // Initialize clients
  const slack = new WebClient(slackToken);
  const config = getMemoryConfig();

  // Override memory path if specified
  if (memoryPathOverride) {
    config.memoryPath = memoryPathOverride;
  }

  // Use includeChannelPatterns (globs) + includeChannelIds (rename-proof IDs)
  const includePatterns = config.includeChannelPatterns;

  // Initialize Linear client if available
  let linearClient: LinearClient | undefined;
  if (process.env.LINEAR_API_KEY) {
    try {
      linearClient = getLinearClient();
      console.log('[Backfill] Linear client initialized');
    } catch (err) {
      console.warn('[Backfill] Linear client failed:', (err as Error).message);
    }
  }

  // Initialize GitSync if enabled
  let gitSync: GitSync | undefined;
  if (!noGit && process.env.MEMORY_GIT_ENABLED !== 'false') {
    gitSync = new GitSync({
      repoPath: config.memoryPath,
      commitPrefix: '[backfill]',
      authorName: process.env.GIT_AUTHOR_NAME || 'agent0-memory-backfill',
      authorEmail: process.env.GIT_AUTHOR_EMAIL || 'agent0@fanatics.com',
    });
    console.log('[Backfill] GitSync enabled');
  }

  console.log('='.repeat(60));
  console.log('Full Backfill');
  console.log('='.repeat(60));
  console.log(`Memory path: ${config.memoryPath}`);
  console.log(`Incident patterns: ${config.incidentChannelPatterns.join(', ')}`);
  console.log(`Include patterns: ${includePatterns.join(', ')}`);
  const channelIdCount = Object.keys(config.includeChannelIds).length;
  if (channelIdCount > 0) {
    console.log(`Include channels (by ID): ${channelIdCount} channels`);
  }
  console.log(`Join channels: ${joinChannels}`);
  console.log(`Include archived: ${includeArchived}`);
  console.log(`Git sync: ${!noGit}`);
  console.log(`Dry run: ${dryRun}`);
  console.log('');

  const result: BackfillResult = {
    channelsDiscovered: 0,
    channelsProcessed: 0,
    incidentChannels: 0,
    regularChannels: 0,
    messagesFetched: 0,
    memoriesCreated: 0,
    memoriesUpdated: 0,
    errors: [],
    durationMs: 0,
  };

  const startTime = Date.now();

  try {
    // Phase 1: Discover channels
    console.log('[Phase 1] Discovering channels...');
    const channels = await discoverChannels(slack, config, specificChannels, joinChannels, includeArchived);
    result.channelsDiscovered = channels.length;

    // Categorize channels
    const incidentChannels = channels.filter((ch) =>
      matchesIncidentPattern(ch.name, config.incidentChannelPatterns)
    );
    const regularChannels = channels.filter(
      (ch) => !matchesIncidentPattern(ch.name, config.incidentChannelPatterns)
    );

    result.incidentChannels = incidentChannels.length;
    result.regularChannels = regularChannels.length;

    console.log(`  Found ${incidentChannels.length} incident channels`);
    console.log(`  Found ${regularChannels.length} regular channels`);

    if (dryRun) {
      console.log('\n[Dry Run] Channels that would be backfilled:');
      console.log('\nIncident channels (full history → single summary):');
      for (const ch of incidentChannels) {
        console.log(`  - ${ch.name} (${ch.id})`);
      }
      console.log('\nRegular channels (thread-by-thread):');
      for (const ch of regularChannels) {
        console.log(`  - ${ch.name} (${ch.id})`);
      }
      result.durationMs = Date.now() - startTime;
      printResults(result);
      return;
    }

    // Create ingester
    const ingester = new StreamingIngester({
      config,
      slackClient: createSlackClientAdapter(slack),
      linearClient,
      updateQmd: true,
      gitSync: undefined, // We'll handle git sync manually after each batch
    });

    // Phase 2: Process incident channels (full history → single tick)
    console.log('\n[Phase 2] Processing incident channels...');
    for (let i = 0; i < incidentChannels.length; i++) {
      const channel = incidentChannels[i];
      console.log(`\n  [${i + 1}/${incidentChannels.length}] ${channel.name}`);

      try {
        const messages = await fetchAllMessages(slack, channel.id);
        result.messagesFetched += messages.length;
        console.log(`    Fetched ${messages.length} messages`);

        // Buffer all messages
        for (const msg of messages) {
          ingester.onMessage(
            { id: channel.id, name: channel.name },
            msg
          );
        }

        // Run single tick to summarize
        console.log('    Summarizing...');
        const tickResult = await ingester.tick();
        result.memoriesCreated += tickResult.memoriesCreated;
        result.memoriesUpdated += tickResult.memoriesUpdated;
        if (tickResult.errors.length > 0) {
          result.errors.push(...tickResult.errors.map((e) => `${channel.name}: ${e}`));
        }
        console.log(`    Done: ${tickResult.memoriesCreated} created, ${tickResult.memoriesUpdated} updated`);

        result.channelsProcessed++;

        // Git sync after each channel
        if (gitSync) {
          try {
            await gitSync.commitAndPush(`${channel.name}: ${tickResult.memoriesCreated} created, ${tickResult.memoriesUpdated} updated`);
          } catch (err) {
            console.warn(`    [GitSync] ${(err as Error).message}`);
          }
        }
      } catch (err) {
        const errMsg = `${channel.name}: ${(err as Error).message}`;
        result.errors.push(errMsg);
        console.error(`    Error: ${(err as Error).message}`);
      }

      // Rate limit
      await sleep(1200);
    }

    // Phase 3: Process regular channels (thread-by-thread)
    console.log('\n[Phase 3] Processing regular channels (thread-by-thread)...');
    for (let i = 0; i < regularChannels.length; i++) {
      const channel = regularChannels[i];
      console.log(`\n  [${i + 1}/${regularChannels.length}] ${channel.name}`);

      try {
        // Fetch channel messages to find threads
        const messages = await fetchAllMessages(slack, channel.id);
        result.messagesFetched += messages.length;

        // Find all threads (messages with replies)
        const threadParents = messages.filter((m) => m.reply_count && m.reply_count > 0);
        console.log(`    Found ${threadParents.length} threads`);

        let threadsProcessed = 0;
        let threadsSkipped = 0;
        for (const parent of threadParents) {
          // Check if this thread needs processing before fetching replies
          const latestReply = (parent as any).latest_reply || parent.ts;
          if (!ingester.threadNeedsUpdate(channel.id, parent.ts, latestReply)) {
            threadsSkipped++;
            continue;
          }

          // Fetch thread replies
          const replies = await fetchThreadReplies(slack, channel.id, parent.ts);

          // Buffer thread messages
          for (const msg of replies) {
            ingester.onMessage(
              { id: channel.id, name: channel.name },
              msg,
              parent.ts // threadTs
            );
          }

          threadsProcessed++;
          await sleep(500); // Lighter rate limit for replies
        }

        if (threadsSkipped > 0) {
          console.log(`    Skipped ${threadsSkipped} unchanged threads`);
        }
        console.log(`    Summarizing ${threadsProcessed} threads...`);
        const tickResult = await ingester.tick();
        result.memoriesCreated += tickResult.memoriesCreated;
        result.memoriesUpdated += tickResult.memoriesUpdated;
        if (tickResult.errors.length > 0) {
          result.errors.push(...tickResult.errors.map((e) => `${channel.name}: ${e}`));
        }
        console.log(`    Done: ${tickResult.memoriesCreated} created, ${tickResult.memoriesUpdated} updated`);

        result.channelsProcessed++;

        // Git sync after each channel
        if (gitSync) {
          try {
            await gitSync.commitAndPush(`${channel.name}: ${tickResult.memoriesCreated} created, ${tickResult.memoriesUpdated} updated`);
          } catch (err) {
            console.warn(`    [GitSync] ${(err as Error).message}`);
          }
        }
      } catch (err) {
        const errMsg = `${channel.name}: ${(err as Error).message}`;
        result.errors.push(errMsg);
        console.error(`    Error: ${(err as Error).message}`);
      }

      await sleep(1200);
    }
  } catch (err) {
    result.errors.push(`Backfill failed: ${(err as Error).message}`);
    console.error(`\nBackfill failed: ${(err as Error).message}`);
  }

  result.durationMs = Date.now() - startTime;
  printResults(result);
}

// =============================================================================
// Helpers
// =============================================================================

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printResults(result: BackfillResult) {
  console.log('\n' + '='.repeat(60));
  console.log('Results');
  console.log('='.repeat(60));
  console.log(`Channels discovered: ${result.channelsDiscovered}`);
  console.log(`  - Incident channels: ${result.incidentChannels}`);
  console.log(`  - Regular channels: ${result.regularChannels}`);
  console.log(`Channels processed: ${result.channelsProcessed}`);
  console.log(`Messages fetched: ${result.messagesFetched}`);
  console.log(`Memories created: ${result.memoriesCreated}`);
  console.log(`Memories updated: ${result.memoriesUpdated}`);
  console.log(`Duration: ${(result.durationMs / 1000 / 60).toFixed(1)} minutes`);
  if (result.errors.length > 0) {
    console.log(`\nErrors (${result.errors.length}):`);
    for (const err of result.errors.slice(0, 10)) {
      console.log(`  - ${err}`);
    }
    if (result.errors.length > 10) {
      console.log(`  ... and ${result.errors.length - 10} more`);
    }
  }
}

async function discoverChannels(
  slack: WebClient,
  config: MemoryConfig,
  specificChannels?: string[],
  joinChannels?: boolean,
  includeArchived?: boolean
): Promise<SlackChannel[]> {
  const channels: SlackChannel[] = [];
  let cursor: string | undefined;

  const matchesChannel = (id: string, name: string) => shouldIncludeChannel(id, name, config);

  do {
    const response = await slack.conversations.list({
      types: 'public_channel,private_channel',
      exclude_archived: !includeArchived, // Only include archived if flag is set
      limit: 200,
      cursor,
    });

    if (!response.ok || !response.channels) {
      throw new Error('Failed to list channels');
    }

    for (const channel of response.channels) {
      const isArchived = (channel as any).is_archived ?? false;
      const ch: SlackChannel = {
        id: channel.id!,
        name: channel.name!,
        is_member: channel.is_member ?? false,
      };

      // Filter by specific channels if provided
      if (specificChannels && specificChannels.length > 0) {
        if (!specificChannels.includes(ch.id) && !specificChannels.includes(ch.name)) {
          continue;
        }
      } else {
        if (!matchesChannel(ch.id, ch.name)) {
          continue;
        }
      }

      // For archived channels, we can't join but may still have access if we were a member
      if (isArchived && includeArchived) {
        // Try to access archived channel - we'll find out if we have access when fetching history
        console.log(`  Found archived channel: ${ch.name}`);
        channels.push({ ...ch, is_member: true }); // Assume we have access, will fail gracefully if not
        continue;
      } else if (isArchived) {
        // Skip archived channels if not explicitly included
        continue;
      }

      // Join if needed (only for non-archived channels)
      if (!ch.is_member && joinChannels) {
        try {
          await slack.conversations.join({ channel: ch.id });
          ch.is_member = true;
          console.log(`  Joined channel: ${ch.name}`);
          await sleep(1200);
        } catch (err) {
          console.warn(`  Failed to join ${ch.name}: ${(err as Error).message}`);
          continue;
        }
      }

      if (ch.is_member) {
        channels.push(ch);
      }
    }

    cursor = response.response_metadata?.next_cursor;
    if (cursor) {
      await sleep(1200);
    }
  } while (cursor);

  return channels;
}

async function fetchAllMessages(slack: WebClient, channelId: string): Promise<SlackMessage[]> {
  const messages: SlackMessage[] = [];
  let cursor: string | undefined;

  do {
    const response = await slack.conversations.history({
      channel: channelId,
      limit: 200,
      cursor,
    });

    if (!response.ok) {
      throw new Error('Failed to fetch channel history');
    }

    if (response.messages) {
      for (const msg of response.messages) {
        messages.push({
          ts: msg.ts!,
          user: msg.user || 'unknown',
          text: msg.text || '',
          thread_ts: msg.thread_ts,
          reply_count: msg.reply_count,
        });
      }
    }

    cursor = response.response_metadata?.next_cursor;
    if (cursor) {
      await sleep(1200);
    }
  } while (cursor);

  // Sort oldest first
  messages.sort((a, b) => a.ts.localeCompare(b.ts));
  return messages;
}

async function fetchThreadReplies(
  slack: WebClient,
  channelId: string,
  threadTs: string
): Promise<SlackMessage[]> {
  const response = await slack.conversations.replies({
    channel: channelId,
    ts: threadTs,
  });

  if (!response.ok || !response.messages) {
    return [];
  }

  return response.messages.map((msg) => ({
    ts: msg.ts!,
    user: msg.user || 'unknown',
    text: msg.text || '',
    thread_ts: msg.thread_ts,
    reply_count: msg.reply_count,
  }));
}

function createSlackClientAdapter(slack: WebClient) {
  return {
    conversations: {
      list: async (opts: any) => {
        const result = await slack.conversations.list(opts);
        return {
          ok: result.ok ?? false,
          channels: result.channels?.map((c) => ({
            id: c.id!,
            name: c.name!,
            is_member: c.is_member ?? false,
          })),
        };
      },
      history: async (opts: any) => {
        const result = await slack.conversations.history(opts);
        return {
          ok: result.ok ?? false,
          messages: result.messages?.map((m) => ({
            ts: m.ts!,
            user: m.user || 'unknown',
            text: m.text || '',
            thread_ts: m.thread_ts,
            reply_count: m.reply_count,
          })),
        };
      },
      replies: async (opts: any) => {
        const result = await slack.conversations.replies(opts);
        return {
          ok: result.ok ?? false,
          messages: result.messages?.map((m) => ({
            ts: m.ts!,
            user: m.user || 'unknown',
            text: m.text || '',
            thread_ts: m.thread_ts,
            reply_count: m.reply_count,
          })),
        };
      },
      info: async (opts: any) => {
        const result = await slack.conversations.info(opts);
        return {
          ok: result.ok ?? false,
          channel: result.channel
            ? {
                id: result.channel.id!,
                name: (result.channel as any).name || result.channel.id!,
                is_member: (result.channel as any).is_member ?? false,
              }
            : undefined,
        };
      },
    },
    users: {
      info: async (opts: { user: string }) => {
        const result = await slack.users.info(opts);
        return {
          ok: result.ok ?? false,
          user: result.user
            ? {
                id: result.user.id!,
                name: result.user.name!,
                real_name: result.user.real_name,
                profile: { email: result.user.profile?.email },
              }
            : undefined,
        };
      },
    },
  };
}

// =============================================================================
// Run
// =============================================================================

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
