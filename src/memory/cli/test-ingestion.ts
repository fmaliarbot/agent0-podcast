#!/usr/bin/env npx ts-node
/**
 * Test ingestion on a single channel
 *
 * Usage:
 *   npx ts-node src/memory/cli/test-ingestion.ts <channel-name-or-id>
 *   npx ts-node src/memory/cli/test-ingestion.ts incident-2025-12-06-bo-around-87-orders
 */

import 'dotenv/config';
import { WebClient } from '@slack/web-api';
import { StreamingIngester } from '../streaming-ingester';
import { getMemoryConfig } from '../types';
import { getLinearClient } from '../../linear/client';

async function main() {
  const channelArg = process.argv[2];
  if (!channelArg) {
    console.error('Usage: npx ts-node src/memory/cli/test-ingestion.ts <channel-name-or-id>');
    process.exit(1);
  }

  const slackToken = process.env.SLACK_BOT_TOKEN;
  if (!slackToken) {
    console.error('SLACK_BOT_TOKEN not set');
    process.exit(1);
  }

  const slackClient = new WebClient(slackToken);
  const config = getMemoryConfig();

  // Override memory path for testing
  const testMemoryPath = process.env.TEST_MEMORY_PATH || './test-memories';
  config.memoryPath = testMemoryPath;

  console.log('='.repeat(60));
  console.log('Test Ingestion');
  console.log('='.repeat(60));
  console.log(`Channel: ${channelArg}`);
  console.log(`Output: ${config.memoryPath}`);
  console.log('');

  // Initialize Linear client if available
  let linearClient;
  if (process.env.LINEAR_API_KEY) {
    try {
      linearClient = getLinearClient();
      console.log('[Test] Linear client initialized');
    } catch (err) {
      console.warn('[Test] Linear client failed:', (err as Error).message);
    }
  } else {
    console.log('[Test] No LINEAR_API_KEY - skipping ticket enrichment');
  }

  // Find channel by name or ID
  console.log('[Test] Looking up channel...');
  let channelId: string;
  let channelName: string;

  if (channelArg.startsWith('C')) {
    // Looks like a channel ID - use it directly
    channelId = channelArg;
    try {
      const info = await slackClient.conversations.info({ channel: channelId });
      if (info.ok && info.channel) {
        channelName = (info.channel as any).name || channelId;
      } else {
        channelName = channelId; // Fallback to ID as name
      }
    } catch {
      channelName = channelId; // Fallback to ID as name
    }
  } else {
    // Assume it's a channel name - try to find it in the existing state file
    channelName = channelArg;

    // Try to find channel ID from ingester state (previously processed channels)
    const statePath = `${config.memoryPath}/ingester-state.json`;
    try {
      const fs = await import('fs');
      if (fs.existsSync(statePath)) {
        const stateData = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
        const existingRecord = Object.values(stateData.incidents || {}).find(
          (r: any) => r.channelName === channelArg || r.channelName.includes(channelArg)
        ) as any;

        if (existingRecord) {
          channelId = existingRecord.channelId;
          channelName = existingRecord.channelName;
          console.log(`[Test] Found channel in state: ${channelName} (${channelId})`);
        }
      }
    } catch {
      // Ignore state read errors
    }

    if (!channelId!) {
      console.error(`Channel "${channelArg}" not found in state.`);
      console.error('Please provide the channel ID (starts with C) or run backfill first.');
      console.error('');
      console.error('Hint: You can find the channel ID by:');
      console.error('  1. Opening the channel in Slack');
      console.error('  2. Click the channel name at the top');
      console.error('  3. Scroll to the bottom - the ID starts with C');
      process.exit(1);
    }
  }

  console.log(`[Test] Found channel: ${channelName} (${channelId})`);

  // Create adapter for SlackClient interface
  const slackClientAdapter = {
    conversations: {
      list: async (opts: any) => {
        const result = await slackClient.conversations.list(opts);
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
        const result = await slackClient.conversations.history(opts);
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
        const result = await slackClient.conversations.replies(opts);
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
        const result = await slackClient.conversations.info(opts);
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
      info: async (opts: { user: string }) => {
        const result = await slackClient.users.info(opts);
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

  // Create ingester
  const ingester = new StreamingIngester({
    slackClient: slackClientAdapter,
    config,
    linearClient,
    updateQmd: false, // Don't update QMD index for test
  });

  // Fetch channel history
  console.log('[Test] Fetching channel history...');
  const history = await slackClient.conversations.history({
    channel: channelId,
    limit: 500,
  });

  if (!history.ok || !history.messages) {
    console.error('Failed to fetch channel history');
    process.exit(1);
  }

  console.log(`[Test] Found ${history.messages.length} messages`);

  // Buffer all messages
  for (const msg of history.messages) {
    ingester.onMessage(
      { id: channelId, name: channelName },
      {
        ts: msg.ts!,
        user: msg.user || 'unknown',
        text: msg.text || '',
        thread_ts: msg.thread_ts,
        reply_count: msg.reply_count,
      }
    );
  }

  // Process
  console.log('[Test] Running tick to process messages...');
  const result = await ingester.tick();

  console.log('');
  console.log('='.repeat(60));
  console.log('Results');
  console.log('='.repeat(60));
  console.log(`Incidents processed: ${result.incidentsProcessed}`);
  console.log(`Threads processed: ${result.threadsProcessed}`);
  console.log(`Memories created: ${result.memoriesCreated}`);
  console.log(`Memories updated: ${result.memoriesUpdated}`);
  if (result.errors.length > 0) {
    console.log(`Errors: ${result.errors.join(', ')}`);
  }

  // Show the output file
  const state = ingester.getState();
  const incidentRecord = Object.values(state.incidents).find(
    (r) => r.channelId === channelId
  );
  if (incidentRecord) {
    console.log(`\nOutput file: ${config.memoryPath}/${incidentRecord.filePath}`);
  }
}

main().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
