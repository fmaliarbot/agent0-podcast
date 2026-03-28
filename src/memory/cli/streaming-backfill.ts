#!/usr/bin/env npx ts-node
/**
 * Streaming Backfill CLI
 *
 * Replays historical Slack messages through the StreamingIngester.
 *
 * Usage:
 *   npx ts-node src/memory/cli/streaming-backfill.ts [options]
 *
 * Options:
 *   --dry-run           Discover channels but don't ingest
 *   --channel <name>    Backfill specific channel(s), comma-separated
 *   --since <date>      Only messages after this date (ISO format)
 *   --include <pattern> Channel patterns to include (default: incident patterns from config)
 *   --tick-interval <m> Simulated tick interval in minutes (default: 60)
 *   --batch             Fetch all messages first, then process once (no intermediate ticks)
 *   --join              Join channels the bot isn't a member of
 */

import { WebClient } from '@slack/web-api';
import { StreamingBackfill, type BackfillProgress } from '../streaming-backfill';
import { getMemoryConfig } from '../types';

async function main() {
  const args = process.argv.slice(2);

  // Parse arguments
  const dryRun = args.includes('--dry-run');
  const joinChannels = args.includes('--join');
  const batchMode = args.includes('--batch');

  const channelIndex = args.indexOf('--channel');
  const channels = channelIndex >= 0 ? args[channelIndex + 1]?.split(',') : undefined;

  const sinceIndex = args.indexOf('--since');
  const since = sinceIndex >= 0 ? args[sinceIndex + 1] : undefined;
  const sinceTs = since ? (new Date(since).getTime() / 1000).toString() : undefined;

  const includeIndex = args.indexOf('--include');
  const includePatterns = includeIndex >= 0 ? args[includeIndex + 1]?.split(',') : undefined;

  const tickIndex = args.indexOf('--tick-interval');
  // In batch mode, use huge interval so only final tick runs
  const tickInterval = batchMode ? 999999999 : (tickIndex >= 0 ? parseInt(args[tickIndex + 1], 10) : 60);

  // Check for required environment variables
  const slackToken = process.env.SLACK_BOT_TOKEN;
  if (!slackToken) {
    console.error('Error: SLACK_BOT_TOKEN environment variable is required');
    process.exit(1);
  }

  // CLI runner handles auth via CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY
  // No need to check here - the runner will fail with a clear error if not configured

  // Initialize Slack client
  const slack = new WebClient(slackToken);

  // Get config
  const config = getMemoryConfig();
  console.log('Memory path:', config.memoryPath);
  console.log('Incident patterns:', config.incidentChannelPatterns);
  console.log('Summarizer provider:', process.env.SUMMARIZER_PROVIDER || process.env.CLI_PROVIDER || 'claude');
  console.log('Summarizer model:', process.env.SUMMARIZER_MODEL || 'haiku');

  if (includePatterns) {
    console.log('Include patterns (override):', includePatterns);
  }
  if (channels) {
    console.log('Specific channels:', channels);
  }
  if (since) {
    console.log('Since:', since);
  }
  console.log('Batch mode:', batchMode, batchMode ? '(fetch all, then process once)' : '');
  console.log('Tick interval:', batchMode ? 'N/A (batch)' : `${tickInterval} minutes`);
  console.log('Join channels:', joinChannels);
  console.log('Dry run:', dryRun);
  console.log('');

  // Create backfill instance
  // Runner is auto-created with SUMMARIZER_PROVIDER and SUMMARIZER_MODEL env vars
  const backfill = new StreamingBackfill({
    config,
    slackClient: slack as any,
    rateLimitDelayMs: 1200,
    tickIntervalMinutes: tickInterval,
    joinChannels,
    includeChannels: includePatterns,
    onProgress: (progress: BackfillProgress) => {
      if (progress.phase === 'discovering') {
        process.stdout.write('\rDiscovering channels...');
      } else if (progress.phase === 'fetching') {
        process.stdout.write(
          `\rFetching: ${progress.channelsCurrent}/${progress.channelsTotal} - ${progress.currentChannel || ''}    `
        );
      } else if (progress.phase === 'processing') {
        process.stdout.write(`\rProcessing ${progress.messagesFetched} messages...`);
      } else if (progress.phase === 'complete') {
        console.log(`\nComplete! Created ${progress.memoriesCreated} memories`);
      }
    },
  });

  // Run backfill
  console.log('Starting streaming backfill...\n');
  const startTime = Date.now();

  try {
    const result = await backfill.run({
      dryRun,
      channels,
      since: sinceTs,
    });

    console.log('\n');
    console.log('='.repeat(50));
    console.log('Backfill Results');
    console.log('='.repeat(50));
    console.log(`Success: ${result.success}`);
    console.log(`Channels discovered: ${result.channelsDiscovered}`);
    console.log(`Channels processed: ${result.channelsProcessed}`);
    console.log(`Messages fetched: ${result.messagesFetched}`);
    console.log(`Memories created: ${result.memoriesCreated}`);
    console.log(`Memories updated: ${result.memoriesUpdated}`);
    console.log(`Ticks simulated: ${result.ticksSimulated}`);
    console.log(`Duration: ${(result.durationMs / 1000).toFixed(1)}s`);

    if (result.errors.length > 0) {
      console.log('\nErrors:');
      for (const err of result.errors.slice(0, 10)) {
        console.log(`  - ${err}`);
      }
      if (result.errors.length > 10) {
        console.log(`  ... and ${result.errors.length - 10} more`);
      }
    }

    process.exit(result.success ? 0 : 1);
  } catch (err) {
    console.error('\nBackfill failed:', (err as Error).message);
    process.exit(1);
  }
}

main();
