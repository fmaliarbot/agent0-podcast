#!/usr/bin/env npx ts-node

/**
 * Trigger Replay Script
 *
 * Sends a replay request to the daemon via NATS to re-run a session.
 *
 * Usage:
 *   npx ts-node scripts/trigger-replay.ts <session-id> [options]
 *
 * Options:
 *   --start-from=planning|coding  Where to start the replay (default: coding)
 *   --level=agent|daemon|full     What level of the stack to test (default: daemon)
 *
 * Examples:
 *   npx ts-node scripts/trigger-replay.ts 833da86e
 *   npx ts-node scripts/trigger-replay.ts 833da86e --start-from=planning
 */

import 'dotenv/config';
import { v4 as uuidv4 } from 'uuid';
import { createNATSClient, Topics } from '../src/nats';
import { ReplayRequest, ReplayResponse, ReplayStartFrom, ReplayLevel } from '../src/nats/types';

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log(`
Usage: npx ts-node scripts/trigger-replay.ts <session-id> [options]

Options:
  --start-from=planning|coding  Where to start the replay (default: coding)
  --level=agent|daemon|full     What level of the stack to test (default: daemon)

Examples:
  npx ts-node scripts/trigger-replay.ts 833da86e
  npx ts-node scripts/trigger-replay.ts 833da86e --start-from=planning
`);
    process.exit(0);
  }

  // Parse arguments
  const sessionId = args[0];
  let startFrom: ReplayStartFrom = 'coding';
  let level: ReplayLevel = 'daemon';

  for (const arg of args.slice(1)) {
    if (arg.startsWith('--start-from=')) {
      startFrom = arg.split('=')[1] as ReplayStartFrom;
    } else if (arg.startsWith('--level=')) {
      level = arg.split('=')[1] as ReplayLevel;
    }
  }

  const replayId = uuidv4().substring(0, 8);

  console.log('='.repeat(60));
  console.log('Agent0 Replay Trigger');
  console.log('='.repeat(60));
  console.log(`Session ID: ${sessionId}`);
  console.log(`Replay ID:  ${replayId}`);
  console.log(`Start From: ${startFrom}`);
  console.log(`Level:      ${level}`);
  console.log('='.repeat(60));

  // Connect to NATS
  const natsUrl = process.env.NATS_URL || 'nats://localhost:4222';
  const natsCredentials = process.env.NATS_CREDENTIALS;

  console.log(`\nConnecting to NATS at ${natsUrl}...`);

  const nats = await createNATSClient({
    servers: natsUrl,
    credentials: natsCredentials,
    name: 'agent0-replay-trigger',
  });

  await nats.connect();
  console.log('Connected to NATS');

  // Subscribe to replay responses
  console.log(`\nSubscribing to replay responses...`);
  await nats.subscribe<ReplayResponse>(
    Topics.replayResponse(replayId),
    (response) => {
      console.log(`\n[Replay Response] Status: ${response.status}`);
      if (response.message) {
        console.log(`  Message: ${response.message}`);
      }
      if (response.prUrl) {
        console.log(`  PR URL: ${response.prUrl}`);
      }
      if (response.error) {
        console.log(`  Error: ${response.error}`);
      }

      // Exit on completion or failure
      if (response.status === 'completed' || response.status === 'failed') {
        console.log('\nReplay finished.');
        process.exit(response.status === 'completed' ? 0 : 1);
      }
    }
  );

  // Build and send replay request
  const request: ReplayRequest = {
    replayId,
    sessionId,
    level,
    startFrom,
    timestamp: new Date().toISOString(),
  };

  console.log(`\nSending replay request...`);
  await nats.publish(Topics.replayRequest(), request);
  console.log('Replay request sent. Waiting for responses...');
  console.log('(Press Ctrl+C to cancel)\n');

  // Keep the process alive to receive responses
  // The process will exit when it receives a 'completed' or 'failed' response
  await new Promise(() => {});
}

main().catch((error) => {
  console.error('Error:', error);
  process.exit(1);
});
