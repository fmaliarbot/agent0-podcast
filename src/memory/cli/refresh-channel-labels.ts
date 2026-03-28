#!/usr/bin/env npx ts-node
/**
 * Refresh Channel Labels CLI
 *
 * Updates the human-readable labels in memory-config.json by looking up
 * current channel names from the Slack API. Channel IDs never change;
 * labels are purely cosmetic.
 *
 * Usage:
 *   SLACK_BOT_TOKEN=xoxb-... npx ts-node src/memory/cli/refresh-channel-labels.ts [config-path]
 *
 * If config-path is not provided, defaults to config/memory-config.json.
 */

import 'dotenv/config';
import { WebClient } from '@slack/web-api';
import * as fs from 'fs';
import * as path from 'path';

async function main() {
  const configPath = process.argv[2] || path.join(process.cwd(), 'config', 'memory-config.json');

  const slackToken = process.env.SLACK_BOT_TOKEN;
  if (!slackToken) {
    console.error('Error: SLACK_BOT_TOKEN environment variable is required');
    process.exit(1);
  }

  if (!fs.existsSync(configPath)) {
    console.error(`Config file not found: ${configPath}`);
    process.exit(1);
  }

  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  const includeChannels: Record<string, string> = config.includeChannels || {};

  const channelIds = Object.keys(includeChannels);
  if (channelIds.length === 0) {
    console.log('No includeChannels entries to refresh.');
    return;
  }

  console.log(`Refreshing labels for ${channelIds.length} channels...`);

  const slack = new WebClient(slackToken);
  let updated = 0;
  let missing = 0;

  for (const channelId of channelIds) {
    const oldLabel = includeChannels[channelId];
    try {
      const result = await slack.conversations.info({ channel: channelId });
      if (result.ok && result.channel) {
        const currentName = (result.channel as any).name;
        if (currentName && currentName !== oldLabel) {
          console.log(`  ${channelId}: ${oldLabel} → ${currentName}`);
          includeChannels[channelId] = currentName;
          updated++;
        }
      }
    } catch (err: any) {
      if (err?.data?.error === 'channel_not_found') {
        console.warn(`  ${channelId}: ${oldLabel} → NOT FOUND (archived/deleted?)`);
        missing++;
      } else {
        console.warn(`  ${channelId}: ${oldLabel} → ERROR: ${err?.message || err}`);
      }
    }
  }

  if (updated > 0) {
    config.includeChannels = includeChannels;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
    console.log(`\nUpdated ${updated} labels, wrote ${configPath}`);
  } else {
    console.log('\nAll labels are up to date.');
  }

  if (missing > 0) {
    console.log(`${missing} channel(s) not found - may be archived or deleted.`);
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
