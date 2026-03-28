#!/usr/bin/env npx ts-node
/**
 * Send approval for a coordinator session to trigger child agent spawning
 */

import 'dotenv/config';
import { createNATSClient, Topics } from '../src/nats';
import { CodeChangeApproval } from '../src/nats/types';

async function main() {
  const coordinatorId = process.argv[2];

  if (!coordinatorId) {
    console.log('Usage: npx ts-node scripts/test-send-approval.ts <coordinator-id>');
    console.log('Example: npx ts-node scripts/test-send-approval.ts 570a5f0f-a7a2-4484-91d7-adf47cc6f2e2');
    process.exit(1);
  }

  console.log('='.repeat(60));
  console.log('Sending Approval');
  console.log('='.repeat(60));
  console.log(`Coordinator ID: ${coordinatorId}`);

  const nats = await createNATSClient({
    servers: process.env.NATS_URL || 'nats://localhost:4222',
    name: 'test-approval',
  });

  const approval: CodeChangeApproval = {
    coordinatorId,
    approved: true,
    slackUserId: 'test-cli',
    timestamp: new Date().toISOString(),
  };

  console.log(`\nSending approval to ${Topics.codeChangeApproval(coordinatorId)}...`);
  await nats.publish(Topics.codeChangeApproval(coordinatorId), approval);

  console.log('Approval sent!');
  console.log('\nCheck daemon logs: tail -f /tmp/agent0/daemon.log');
  console.log('Check logs dir: ls -la /Users/mleung/dev/agent0/logs/');

  await nats.disconnect();
}

main().catch(console.error);
