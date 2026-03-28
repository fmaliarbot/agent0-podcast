#!/usr/bin/env ts-node
/**
 * Memory Backfill CLI
 *
 * Pre-populate the memory system with historical Slack incident channels.
 *
 * Usage:
 *   npm run memory:backfill                         # Full backfill
 *   npm run memory:backfill -- --channel inc-redis  # Single channel
 *   npm run memory:backfill -- --incremental        # Only new messages
 *   npm run memory:backfill -- --dry-run            # Preview channels
 *   npm run memory:backfill -- --since 1704067200   # Since timestamp
 *
 * Environment:
 *   SLACK_BOT_TOKEN - Required for Slack API access
 *   MEMORY_PATH - Memory storage directory (default: /memory)
 *   QMD_COLLECTION_NAME - QMD collection name (default: agent0-memory)
 */

import 'dotenv/config';
import { WebClient } from '@slack/web-api';
import { MemoryBackfill, type BackfillSlackClient, type BackfillProgress } from '../backfill';
import { getMemoryConfig } from '../types';
import { getBackfillStats, loadBackfillState } from '../backfill-state';

// =============================================================================
// CLI Argument Parsing
// =============================================================================

interface CliArgs {
  channel?: string;
  incremental: boolean;
  dryRun: boolean;
  since?: string;
  stats: boolean;
  help: boolean;
  join: boolean;
}

function parseArgs(): CliArgs {
  const args = process.argv.slice(2);
  const result: CliArgs = {
    incremental: false,
    dryRun: false,
    stats: false,
    help: false,
    join: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--channel' || arg === '-c') {
      result.channel = args[++i];
    } else if (arg === '--incremental' || arg === '-i') {
      result.incremental = true;
    } else if (arg === '--dry-run' || arg === '-n') {
      result.dryRun = true;
    } else if (arg === '--since' || arg === '-s') {
      result.since = args[++i];
    } else if (arg === '--stats') {
      result.stats = true;
    } else if (arg === '--join' || arg === '-j') {
      result.join = true;
    } else if (!arg.startsWith('-')) {
      // Positional arg - treat as channel
      result.channel = arg;
    }
  }

  return result;
}

function printHelp(): void {
  console.log(`
Memory Backfill CLI - Pre-populate memory from historical Slack channels

USAGE:
  npm run memory:backfill [OPTIONS]

OPTIONS:
  --channel, -c <name>   Backfill a specific channel (by name or ID)
  --incremental, -i      Only fetch messages newer than last backfill
  --dry-run, -n          Preview channels without ingesting
  --since, -s <ts>       Only fetch messages since this Slack timestamp
  --join, -j             Auto-join matching public channels bot isn't a member of
  --stats                Show backfill statistics and exit
  --help, -h             Show this help message

EXAMPLES:
  npm run memory:backfill                           # Full backfill of all incident channels
  npm run memory:backfill -- --channel inc-redis    # Backfill single channel
  npm run memory:backfill -- --incremental          # Update with new messages only
  npm run memory:backfill -- --dry-run              # Preview what would be backfilled
  npm run memory:backfill -- --join                 # Join matching channels automatically
  npm run memory:backfill -- --stats                # Show backfill progress

ENVIRONMENT:
  SLACK_BOT_TOKEN        Slack bot token (required)
  ANTHROPIC_API_KEY      Anthropic API key for Claude summaries (required)
  MEMORY_PATH            Memory storage directory (default: /memory)
  QMD_COLLECTION_NAME    QMD collection name (default: agent0-memory)
  MEMORY_INCIDENT_PATTERNS  Comma-separated channel patterns (default: incident-*)
`);
}

// =============================================================================
// Progress Display
// =============================================================================

function formatProgress(progress: BackfillProgress): string {
  const phases: Record<string, string> = {
    discovering: '🔍 Discovering channels',
    backfilling: '📥 Backfilling',
    indexing: '📇 Updating index',
    complete: '✅ Complete',
  };

  const phase = phases[progress.phase] || progress.phase;

  if (progress.phase === 'backfilling' && progress.currentChannel) {
    const pct = ((progress.channelsProcessed / progress.channelsTotal) * 100).toFixed(0);
    return `${phase}: ${progress.currentChannel} (${progress.channelsProcessed}/${progress.channelsTotal} - ${pct}%)`;
  }

  if (progress.phase === 'complete') {
    return `${phase}: ${progress.channelsProcessed} channels, ${progress.messagesProcessed} messages`;
  }

  return phase;
}

// =============================================================================
// Slack Client Adapter
// =============================================================================

function createSlackClientAdapter(webClient: WebClient): BackfillSlackClient {
  return {
    conversations: {
      list: async (opts) => {
        const result = await webClient.conversations.list(opts);
        return {
          ok: result.ok ?? false,
          channels: result.channels?.map((c) => ({
            id: c.id!,
            name: c.name!,
            is_member: c.is_member ?? false,
          })),
          response_metadata: result.response_metadata,
        };
      },
      join: async (opts) => {
        const result = await webClient.conversations.join(opts);
        return {
          ok: result.ok ?? false,
          channel: result.channel
            ? {
                id: result.channel.id!,
                name: result.channel.name || result.channel.id!,
                is_member: true,
              }
            : undefined,
          error: result.error,
        };
      },
      history: async (opts) => {
        const result = await webClient.conversations.history(opts);
        return {
          ok: result.ok ?? false,
          messages: result.messages?.map((m) => ({
            ts: m.ts!,
            user: m.user || 'unknown',
            text: m.text || '',
            thread_ts: m.thread_ts,
            reply_count: m.reply_count,
          })),
          response_metadata: result.response_metadata,
        };
      },
      info: async (opts) => {
        const result = await webClient.conversations.info(opts);
        return {
          ok: result.ok ?? false,
          channel: result.channel
            ? {
                id: result.channel.id!,
                name: result.channel.name || result.channel.id!,
                is_member: result.channel.is_member ?? false,
              }
            : undefined,
        };
      },
    },
    users: {
      info: async (opts) => {
        const result = await webClient.users.info(opts);
        return {
          ok: result.ok ?? false,
          user: result.user
            ? {
                id: result.user.id!,
                name: result.user.name || result.user.id!,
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
// Main
// =============================================================================

async function main(): Promise<void> {
  const args = parseArgs();

  if (args.help) {
    printHelp();
    process.exit(0);
  }

  const config = getMemoryConfig();

  // Show stats and exit
  if (args.stats) {
    const state = loadBackfillState(config.memoryPath);
    const stats = getBackfillStats(state);

    console.log('Backfill Statistics');
    console.log('='.repeat(40));
    console.log(`Total channels tracked: ${stats.total}`);
    console.log(`  Pending: ${stats.pending}`);
    console.log(`  In Progress: ${stats.inProgress}`);
    console.log(`  Complete: ${stats.complete}`);
    console.log(`  Error: ${stats.error}`);
    console.log(`Total messages ingested: ${stats.totalMessages}`);

    if (state.lastRun) {
      console.log(`Last run: ${state.lastRun}`);
    }

    // Show channels with errors
    const errorChannels = Object.entries(state.channels)
      .filter(([, c]) => c.status === 'error')
      .map(([id, c]) => ({ id, name: c.name, error: c.error }));

    if (errorChannels.length > 0) {
      console.log('\nChannels with errors:');
      for (const ch of errorChannels) {
        console.log(`  - ${ch.name} (${ch.id}): ${ch.error}`);
      }
    }

    process.exit(0);
  }

  // Check for required environment variables
  const slackToken = process.env.SLACK_BOT_TOKEN;
  if (!slackToken) {
    console.error('Error: SLACK_BOT_TOKEN environment variable is required');
    console.error('Set it in your .env file or export it before running');
    process.exit(1);
  }

  // CLI runner handles auth via CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY
  // No need to check here - the runner will fail with a clear error if not configured

  console.log('Memory Backfill');
  console.log('='.repeat(60));
  console.log(`Memory path: ${config.memoryPath}`);
  console.log(`QMD collection: ${config.qmdCollectionName}`);
  console.log(`Incident patterns: ${config.incidentChannelPatterns.join(', ')}`);
  console.log(`Summarizer provider: ${process.env.SUMMARIZER_PROVIDER || process.env.CLI_PROVIDER || 'claude'}`);
  console.log(`Summarizer model: ${process.env.SUMMARIZER_MODEL || 'haiku'}`);
  console.log('');

  if (args.channel) {
    console.log(`Mode: Single channel (${args.channel})`);
  } else if (args.incremental) {
    console.log('Mode: Incremental (new messages only)');
  } else {
    console.log('Mode: Full backfill');
  }

  if (args.join) {
    console.log('🔗 Auto-join enabled - will join matching public channels');
  }

  if (args.dryRun) {
    console.log('⚠️  Dry run - no data will be ingested');
  }

  console.log('='.repeat(60));
  console.log('');

  // Create Slack client
  const webClient = new WebClient(slackToken);
  const slackClient = createSlackClientAdapter(webClient);

  // Create backfill instance
  // Runner is auto-created with SUMMARIZER_PROVIDER and SUMMARIZER_MODEL env vars
  const backfill = new MemoryBackfill({
    config,
    slackClient,
    onProgress: (progress) => {
      console.log(formatProgress(progress));
    },
  });

  // Run backfill
  const startTime = Date.now();
  const result = await backfill.runBackfill({
    channel: args.channel,
    incremental: args.incremental,
    dryRun: args.dryRun,
    since: args.since,
    joinChannels: args.join,
  });

  const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);

  // Print results
  console.log('');
  console.log('='.repeat(60));
  console.log('Results');
  console.log('='.repeat(60));
  console.log(`Status: ${result.success ? '✅ Success' : '❌ Completed with errors'}`);
  console.log(`Duration: ${durationSec}s`);
  console.log(`Channels discovered: ${result.channelsDiscovered}`);
  console.log(`Channels processed: ${result.channelsProcessed}`);
  console.log(`Messages ingested: ${result.messagesIngested}`);

  if (result.errors.length > 0) {
    console.log('');
    console.log('Errors:');
    for (const error of result.errors) {
      console.log(`  - ${error}`);
    }
  }

  process.exit(result.success ? 0 : 1);
}

main().catch((error) => {
  console.error('Fatal error:', error.message);
  process.exit(1);
});
