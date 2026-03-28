/**
 * Test script to verify Slack bot dry-run mode works
 *
 * Sends a fake child agent response via NATS to trigger Slack posting
 */

import { createNATSClient, Topics } from '../src/nats';
import type { ChildAgentResponseChunk } from '../src/nats/types';

async function main() {
  console.log('='.repeat(60));
  console.log('Dry-Run Test - Sending fake child agent response');
  console.log('='.repeat(60));

  const nats = await createNATSClient({
    servers: process.env.NATS_URL || 'nats://localhost:4222',
    name: 'dry-run-test',
  });

  // Create a fake child agent response that would trigger Slack posting
  const fakeChunk: ChildAgentResponseChunk = {
    coordinatorId: 'replay-test-dry-run',  // replay- prefix so Slack bot handles it
    repo: 'live-api',
    botId: 'default',
    chunk: 'This is a test message to verify dry-run mode works!',
    chunkType: 'text',
    chunkIndex: 0,
    isComplete: false,
    timestamp: new Date().toISOString(),
  };

  console.log('\nPublishing fake child agent response...');
  console.log('Topic:', Topics.codeChangeChildAgentResponse('replay-test-dry-run', 'live-api'));
  console.log('Chunk:', JSON.stringify(fakeChunk, null, 2));

  await nats.publish(
    Topics.codeChangeChildAgentResponse('replay-test-dry-run', 'live-api'),
    fakeChunk
  );

  console.log('\n✅ Message published!');
  console.log('\nCheck Slack bot logs for:');
  console.log('  [Slack DRY-RUN] postMessage: { ... }');

  // Send a completion message too
  const completeChunk: ChildAgentResponseChunk = {
    ...fakeChunk,
    chunk: 'Test completed!',
    chunkIndex: 1,
    isComplete: true,
  };

  await nats.publish(
    Topics.codeChangeChildAgentResponse('replay-test-dry-run', 'live-api'),
    completeChunk
  );

  console.log('\n✅ Completion message published!');

  await nats.disconnect();
  console.log('\nTest complete. Verify Slack bot logs show dry-run messages.');
}

main().catch(console.error);
