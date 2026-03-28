#!/usr/bin/env ts-node
/**
 * Test CLI for Agent0
 *
 * Simulates the Slack bot by sending investigation requests via NATS
 * and printing the streamed responses.
 *
 * Usage:
 *   npm run test:investigate "your question here"
 *   npm run test:investigate "why are instant rips failing on stream abc-123" --app live-api
 */

import 'dotenv/config';
import { createNATSClient, Topics } from '../nats';
import { InvestigationRequest, InvestigationResponseChunk, InvestigationComplete } from '../nats/types';
import { v4 as uuidv4 } from 'uuid';

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help') {
    console.log(`
Agent0 Test CLI

Usage:
  npm run test:investigate "your question here"
  npm run test:investigate "question" --app live-api
  npm run test:investigate "question" --app pwcc --stream abc-123

Options:
  --app <app>       Target app: live-api, live-web, live-os, back-office, pwcc, product-sync-service, umbrella, fanatics-live-ios, fanatics-live-android, sensu, fanatics-botnet, agentskills, all (default: all)
  --stream <id>     Stream/show ID for context
  --user <email>    User email for context
  --order <id>      Order ID for context

Examples:
  npm run test:investigate "why are checkouts slow"
  npm run test:investigate "instant rips failing" --app live-api --stream abc-123
  npm run test:investigate "user can't login" --app live-web --user john@example.com
`);
    process.exit(0);
  }

  // Parse arguments
  const prompt = args[0];
  let app = 'all';
  let streamId: string | undefined;
  let userEmail: string | undefined;
  let orderId: string | undefined;

  for (let i = 1; i < args.length; i++) {
    switch (args[i]) {
      case '--app':
        app = args[++i];
        break;
      case '--stream':
        streamId = args[++i];
        break;
      case '--user':
        userEmail = args[++i];
        break;
      case '--order':
        orderId = args[++i];
        break;
    }
  }

  console.log('='.repeat(60));
  console.log('Agent0 Test CLI');
  console.log('='.repeat(60));
  console.log(`Prompt: ${prompt}`);
  console.log(`App: ${app}`);
  if (streamId) console.log(`Stream ID: ${streamId}`);
  if (userEmail) console.log(`User: ${userEmail}`);
  if (orderId) console.log(`Order: ${orderId}`);
  console.log('='.repeat(60));
  console.log('');

  // Connect to NATS
  console.log('[CLI] Connecting to NATS...');
  const nats = await createNATSClient({
    servers: process.env.NATS_URL,
    credentials: process.env.NATS_CREDENTIALS,
    name: 'agent0-test-cli',
  });

  const investigationId = uuidv4();
  console.log(`[CLI] Investigation ID: ${investigationId}`);
  console.log('');

  // Subscribe to responses BEFORE sending request
  let responseBuffer = '';
  let isComplete = false;

  // Subscribe to response chunks
  await nats.subscribe<InvestigationResponseChunk>(
    Topics.investigationResponse(investigationId),
    (chunk) => {
      if (chunk.chunk) {
        // Handle both string and object chunks
        const text = typeof chunk.chunk === 'string' ? chunk.chunk : JSON.stringify(chunk.chunk);
        process.stdout.write(text);
        responseBuffer += text;
      }
      if (chunk.isComplete) {
        isComplete = true;
      }
    }
  );

  // Subscribe to completion
  await nats.subscribe<InvestigationComplete>(
    Topics.investigationComplete(investigationId),
    (complete) => {
      console.log('');
      console.log('');
      console.log('='.repeat(60));
      console.log(`Investigation ${complete.success ? 'COMPLETED' : 'FAILED'}`);
      console.log(`Duration: ${complete.duration}ms`);
      if (complete.error) {
        console.log(`Error: ${complete.error}`);
      }
      if (complete.worktreePath) {
        console.log(`Worktree: ${complete.worktreePath}`);
      }
      console.log('='.repeat(60));

      // Exit after completion
      setTimeout(() => {
        nats.disconnect();
        process.exit(complete.success ? 0 : 1);
      }, 1000);
    }
  );

  // Build context
  const context: any = {};
  if (streamId) context.streamId = streamId;
  if (userEmail) context.userEmail = userEmail;
  if (orderId) context.orderId = orderId;

  // Send investigation request
  const request: InvestigationRequest = {
    id: investigationId,
    botId: 'test-cli',
    slackUserId: 'test-cli',
    slackUserName: 'Test CLI User',
    slackChannel: 'test',
    slackThreadTs: Date.now().toString(),
    app: app as any,
    prompt,
    context: Object.keys(context).length > 0 ? context : undefined,
    createdAt: new Date().toISOString(),
  };

  console.log('[CLI] Sending investigation request...');
  console.log('');
  console.log('--- Response Stream ---');
  console.log('');

  await nats.publish(Topics.investigationRequest(), request);

  // Timeout after 10 minutes
  setTimeout(() => {
    if (!isComplete) {
      console.log('');
      console.log('[CLI] Timeout - no response received after 10 minutes');
      nats.disconnect();
      process.exit(1);
    }
  }, 600000);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
