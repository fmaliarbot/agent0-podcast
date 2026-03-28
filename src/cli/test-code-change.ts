#!/usr/bin/env ts-node
/**
 * Test CLI for Code Changes
 *
 * Simulates the Slack bot by sending code change requests via NATS
 * and handling the approval flow interactively.
 *
 * Usage:
 *   npm run test:codechange "your request here"
 *   npm run test:codechange "fix IRB-123 auth bug" --app live-api
 */

import 'dotenv/config';
import * as readline from 'readline';
import { createNATSClient, Topics } from '../nats';
import { CodeChangeRequest, CoordinatorStatusUpdate, CodeChangeApproval } from '../nats/types';
import { v4 as uuidv4 } from 'uuid';

// Create readline interface for interactive prompts
function createReadline(): readline.Interface {
  return readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
}

function askQuestion(rl: readline.Interface, question: string): Promise<string> {
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      resolve(answer);
    });
  });
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help') {
    console.log(`
Agent0 Code Change Test CLI

Usage:
  npm run test:codechange "your request here"
  npm run test:codechange "fix the auth bug" --app live-api
  npm run test:codechange "implement IRB-123" --app live-api --auto-approve

Options:
  --app <app>       Target app: live-api, live-web, live-os, back-office, pwcc, product-sync-service, umbrella, fanatics-live-ios, fanatics-live-android, sensu, fanatics-botnet, agentskills (default: live-api)
  --auto-approve    Automatically approve the plan (for E2E testing)

Environment Variables (for daemon):
  LINEAR_MOCK_MODE=true   Skip actual Linear ticket creation (mock mode)

Examples:
  # Normal mode (creates real Linear tickets)
  npm run test:codechange "fix the slow checkout bug"

  # Mock mode (no Linear tickets - start daemon with LINEAR_MOCK_MODE=true)
  LINEAR_MOCK_MODE=true npm run dev:daemon  # In another terminal
  npm run test:codechange "implement IRB-123 feature" --app live-api
`);
    process.exit(0);
  }

  // Parse arguments
  const prompt = args[0];
  let app = 'live-api';
  let autoApprove = false;

  for (let i = 1; i < args.length; i++) {
    switch (args[i]) {
      case '--app':
        app = args[++i];
        break;
      case '--auto-approve':
        autoApprove = true;
        break;
    }
  }

  console.log('='.repeat(60));
  console.log('Agent0 Code Change Test CLI');
  console.log('='.repeat(60));
  console.log(`Prompt: ${prompt}`);
  console.log(`App: ${app}`);
  console.log('='.repeat(60));
  console.log('');

  // Connect to NATS
  console.log('[CLI] Connecting to NATS...');
  const nats = await createNATSClient({
    servers: process.env.NATS_URL,
    credentials: process.env.NATS_CREDENTIALS,
    name: 'agent0-codechange-cli',
  });

  const requestId = uuidv4();
  console.log(`[CLI] Code Change ID: ${requestId}`);
  console.log('');

  // Create readline for interactive prompts
  const rl = createReadline();
  let isComplete = false;

  // Subscribe to status updates BEFORE sending request
  await nats.subscribe<CoordinatorStatusUpdate>(
    Topics.codeChangeCoordinatorStatus(requestId),
    async (status) => {
      console.log('');
      console.log(`[Status] ${status.status}`);

      if (status.status === 'planning') {
        console.log('  Investigating and creating implementation plan...');
      }

      if (status.status === 'awaiting_approval') {
        console.log('');
        console.log('='.repeat(60));
        console.log('IMPLEMENTATION PLAN READY');
        console.log('='.repeat(60));

        if (status.ticket) {
          console.log(`Ticket: ${status.ticket.identifier}`);
          console.log(`URL: ${status.ticket.url}`);
        }

        if (status.plan) {
          console.log('');
          console.log('Summary:');
          console.log(status.plan.summary);

          if (status.plan.repoUrl) {
            console.log('');
            console.log(`Full Plan: ${status.plan.repoUrl}`);
          }
        }

        console.log('');
        console.log('='.repeat(60));

        // Auto-approve or prompt for approval
        let approved = false;
        if (autoApprove) {
          console.log('[CLI] Auto-approving plan...');
          approved = true;
        } else {
          const answer = await askQuestion(rl, 'Type "go" to proceed or "abort" to cancel: ');
          approved = answer.toLowerCase() === 'go';
        }

        const approval: CodeChangeApproval = {
          coordinatorId: requestId,
          approved,
          slackUserId: 'test-cli',
          comment: !approved ? 'Aborted via CLI' : undefined,
          timestamp: new Date().toISOString(),
        };

        console.log('');
        console.log(`[CLI] Sending ${approval.approved ? 'approval' : 'rejection'}...`);
        await nats.publish(Topics.codeChangeApproval(requestId), approval);
      }

      if (status.status === 'executing') {
        console.log('  Creating worktrees and spawning agents...');

        if (status.childAgents && status.childAgents.length > 0) {
          for (const child of status.childAgents) {
            console.log(`  [${child.repo}] ${child.status}`);
          }
        }
      }

      if (status.status === 'completed') {
        isComplete = true;
        console.log('');
        console.log('='.repeat(60));
        console.log('CODE CHANGE COMPLETE');
        console.log('='.repeat(60));

        if (status.ticket) {
          console.log(`Ticket: ${status.ticket.url}`);
        }

        if (status.childAgents && status.childAgents.length > 0) {
          console.log('');
          console.log('Pull Requests:');
          for (const child of status.childAgents) {
            if (child.prUrl) {
              console.log(`  [${child.repo}] ${child.prUrl}`);
            } else if (child.status === 'completed') {
              console.log(`  [${child.repo}] Completed (no PR)`);
            } else if (child.status === 'failed') {
              console.log(`  [${child.repo}] FAILED: ${child.error}`);
            }
          }
        }

        if (status.summary) {
          console.log('');
          console.log('Summary:');
          console.log(status.summary);
        }

        console.log('='.repeat(60));

        // Clean up
        rl.close();
        setTimeout(() => {
          nats.disconnect();
          process.exit(0);
        }, 1000);
      }

      if (status.status === 'aborted') {
        isComplete = true;
        console.log('');
        console.log('='.repeat(60));
        console.log('CODE CHANGE ABORTED');
        console.log('='.repeat(60));

        rl.close();
        setTimeout(() => {
          nats.disconnect();
          process.exit(1);
        }, 1000);
      }
    }
  );

  // Send code change request
  const request: CodeChangeRequest = {
    id: requestId,
    botId: 'test-cli',
    slackUserId: 'test-cli',
    slackUserName: 'Test CLI User',
    slackChannel: 'test',
    slackThreadTs: Date.now().toString(),
    prompt,
    repos: [app as any],
    createdAt: new Date().toISOString(),
  };

  console.log('[CLI] Sending code change request...');
  console.log('');

  await nats.publish(Topics.codeChangeRequest(), request);

  // Timeout after 30 minutes
  setTimeout(() => {
    if (!isComplete) {
      console.log('');
      console.log('[CLI] Timeout - no completion after 30 minutes');
      rl.close();
      nats.disconnect();
      process.exit(1);
    }
  }, 1800000);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
