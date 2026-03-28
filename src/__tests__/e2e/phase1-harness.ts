#!/usr/bin/env npx ts-node
/**
 * Phase 1 E2E Test Harness
 *
 * Tests the refactored ClaudeRunner via NATS without Slack.
 * Injects messages directly to NATS and verifies daemon responses.
 *
 * Usage: npx ts-node src/__tests__/e2e/phase1-harness.ts
 */

import { createNATSClient, Topics, NATSClient } from '../../nats';
import type {
  InvestigationRequest,
  InvestigationResponseChunk,
  InvestigationFollowup,
  InvestigationComplete,
} from '../../nats/types';
import { v4 as uuidv4 } from 'uuid';

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const TIMEOUT_MS = 120000; // 2 minutes per test

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
  duration: number;
  chunks: number;
}

class Phase1TestHarness {
  private nats: NATSClient | null = null;
  private results: TestResult[] = [];

  async connect(): Promise<void> {
    console.log(`\n🔌 Connecting to NATS at ${NATS_URL}...`);
    this.nats = await createNATSClient({
      servers: NATS_URL,
      name: 'phase1-test-harness',
    });
    console.log('✅ Connected to NATS\n');
  }

  async disconnect(): Promise<void> {
    if (this.nats) {
      await this.nats.disconnect();
    }
  }

  /**
   * Test 1: Basic Investigation
   * Validates startSession() with investigation mode
   */
  async testBasicInvestigation(): Promise<TestResult> {
    const testName = 'Basic Investigation';
    const startTime = Date.now();
    console.log(`\n📝 Test: ${testName}`);
    console.log('─'.repeat(50));

    const investigationId = uuidv4();
    const chunks: InvestigationResponseChunk[] = [];
    let completed = false;
    let error: string | undefined;

    try {
      // Subscribe to responses
      await this.nats!.subscribe<InvestigationResponseChunk>(
        Topics.investigationResponse(investigationId),
        (chunk) => {
          chunks.push(chunk);
          if (chunk.chunkType === 'text' && chunk.chunk) {
            process.stdout.write('.');
          }
          if (chunk.isComplete) {
            completed = true;
          }
        }
      );

      // Publish investigation request
      const request: InvestigationRequest = {
        id: investigationId,
        botId: 'test-harness',
        slackUserId: 'U_TEST_USER',
        slackUserName: 'test-harness',
        slackChannel: 'C_FAKE_CHANNEL',
        slackThreadTs: '1234567890.123456',
        prompt: 'What is 2+2? Reply with just the number.',
        app: 'agent0',
        createdAt: new Date().toISOString(),
      };

      console.log(`📤 Publishing investigation request: ${investigationId.substring(0, 8)}...`);
      await this.nats!.publish(Topics.investigationRequest(), request);

      // Wait for completion
      const result = await this.waitForCompletion(() => completed, TIMEOUT_MS);

      console.log(`\n📥 Received ${chunks.length} chunks`);

      if (!result) {
        error = 'Timeout waiting for completion';
      } else if (chunks.length === 0) {
        error = 'No response chunks received';
      }

      return {
        name: testName,
        passed: !error && completed,
        error,
        duration: Date.now() - startTime,
        chunks: chunks.length,
      };
    } catch (e) {
      return {
        name: testName,
        passed: false,
        error: e instanceof Error ? e.message : String(e),
        duration: Date.now() - startTime,
        chunks: chunks.length,
      };
    }
  }

  /**
   * Test 2: Investigation Followup
   * Validates resumeSession() with --resume flag
   */
  async testInvestigationFollowup(): Promise<TestResult> {
    const testName = 'Investigation Followup';
    const startTime = Date.now();
    console.log(`\n📝 Test: ${testName}`);
    console.log('─'.repeat(50));

    const investigationId = uuidv4();
    const chunks: InvestigationResponseChunk[] = [];
    let initialCompleted = false;
    let followupCompleted = false;
    let error: string | undefined;

    try {
      // Subscribe to responses
      await this.nats!.subscribe<InvestigationResponseChunk>(
        Topics.investigationResponse(investigationId),
        (chunk) => {
          chunks.push(chunk);
          if (chunk.chunkType === 'text' && chunk.chunk) {
            process.stdout.write('.');
          }
          if (chunk.isComplete) {
            if (!initialCompleted) {
              initialCompleted = true;
            } else {
              followupCompleted = true;
            }
          }
        }
      );

      // Step 1: Initial investigation
      const request: InvestigationRequest = {
        id: investigationId,
        botId: 'test-harness',
        slackUserId: 'U_TEST_USER',
        slackUserName: 'test-harness',
        slackChannel: 'C_FAKE_CHANNEL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Remember the number 42. Just say "OK, I will remember 42"',
        app: 'agent0',
        createdAt: new Date().toISOString(),
      };

      console.log(`📤 Publishing initial investigation: ${investigationId.substring(0, 8)}...`);
      await this.nats!.publish(Topics.investigationRequest(), request);

      // Wait for initial completion
      await this.waitForCompletion(() => initialCompleted, TIMEOUT_MS);
      console.log(`\n✅ Initial investigation completed (${chunks.length} chunks)`);

      // Step 2: Send followup
      const followup: InvestigationFollowup = {
        id: investigationId,
        botId: 'test-harness',
        slackUserId: 'U_TEST_USER',
        slackChannel: 'C_FAKE_CHANNEL',
        slackThreadTs: '1234567890.123456',
        prompt: 'What number did I ask you to remember? Reply with just the number.',
        timestamp: new Date().toISOString(),
      };

      const chunksBeforeFollowup = chunks.length;
      console.log(`📤 Publishing followup...`);
      await this.nats!.publish(Topics.investigationFollowup(investigationId), followup);

      // Wait for followup completion
      const result = await this.waitForCompletion(() => followupCompleted, TIMEOUT_MS);

      const followupChunks = chunks.length - chunksBeforeFollowup;
      console.log(`\n📥 Followup received ${followupChunks} chunks`);

      // Check if response mentions 42
      const responseText = chunks
        .filter(c => c.chunkType === 'text')
        .map(c => c.chunk)
        .join('');

      if (!result) {
        error = 'Timeout waiting for followup completion';
      } else if (!responseText.includes('42')) {
        error = `Session context not maintained - response doesn't mention 42: ${responseText.substring(0, 100)}`;
      }

      return {
        name: testName,
        passed: !error && followupCompleted,
        error,
        duration: Date.now() - startTime,
        chunks: chunks.length,
      };
    } catch (e) {
      return {
        name: testName,
        passed: false,
        error: e instanceof Error ? e.message : String(e),
        duration: Date.now() - startTime,
        chunks: chunks.length,
      };
    }
  }

  /**
   * Test 3: Investigation completes without error
   * (Code change flow requires more setup - testing basic completion)
   */
  async testInvestigationCompletion(): Promise<TestResult> {
    const testName = 'Investigation Completion';
    const startTime = Date.now();
    console.log(`\n📝 Test: ${testName}`);
    console.log('─'.repeat(50));

    const investigationId = uuidv4();
    const chunks: InvestigationResponseChunk[] = [];
    let completed = false;
    let hasError = false;
    let error: string | undefined;

    try {
      await this.nats!.subscribe<InvestigationResponseChunk>(
        Topics.investigationResponse(investigationId),
        (chunk) => {
          chunks.push(chunk);
          if (chunk.chunkType === 'text' && chunk.chunk) {
            process.stdout.write('.');
          }
          if (chunk.chunkType === 'error') {
            hasError = true;
          }
          if (chunk.isComplete) {
            completed = true;
          }
        }
      );

      const request: InvestigationRequest = {
        id: investigationId,
        botId: 'test-harness',
        slackUserId: 'U_TEST_USER',
        slackUserName: 'test-harness',
        slackChannel: 'C_FAKE_CHANNEL',
        slackThreadTs: '1234567890.123456',
        prompt: 'List 3 files in the src/daemon/runners directory. Be brief.',
        app: 'agent0',
        createdAt: new Date().toISOString(),
      };

      console.log(`📤 Publishing investigation: ${investigationId.substring(0, 8)}...`);
      await this.nats!.publish(Topics.investigationRequest(), request);

      const result = await this.waitForCompletion(() => completed, TIMEOUT_MS);

      console.log(`\n📥 Received ${chunks.length} chunks`);

      if (!result) {
        error = 'Timeout waiting for completion';
      } else if (hasError) {
        const errorChunk = chunks.find(c => c.chunkType === 'error');
        error = `Investigation returned error: ${errorChunk?.chunk}`;
      }

      // Check response mentions the new runner files
      const responseText = chunks
        .filter(c => c.chunkType === 'text')
        .map(c => c.chunk)
        .join('');

      if (!error && !responseText.toLowerCase().includes('runner')) {
        error = `Response doesn't mention runner files: ${responseText.substring(0, 200)}`;
      }

      return {
        name: testName,
        passed: !error && completed && !hasError,
        error,
        duration: Date.now() - startTime,
        chunks: chunks.length,
      };
    } catch (e) {
      return {
        name: testName,
        passed: false,
        error: e instanceof Error ? e.message : String(e),
        duration: Date.now() - startTime,
        chunks: chunks.length,
      };
    }
  }

  private async waitForCompletion(
    condition: () => boolean,
    timeoutMs: number
  ): Promise<boolean> {
    const startTime = Date.now();
    while (!condition() && Date.now() - startTime < timeoutMs) {
      await new Promise(r => setTimeout(r, 500));
    }
    return condition();
  }

  async runAllTests(): Promise<void> {
    console.log('═'.repeat(60));
    console.log('  Phase 1 E2E Test Harness');
    console.log('  Testing refactored ClaudeRunner via NATS');
    console.log('═'.repeat(60));

    await this.connect();

    // Run tests
    this.results.push(await this.testBasicInvestigation());
    this.results.push(await this.testInvestigationFollowup());
    this.results.push(await this.testInvestigationCompletion());

    await this.disconnect();

    // Print summary
    this.printSummary();
  }

  private printSummary(): void {
    console.log('\n' + '═'.repeat(60));
    console.log('  Test Results');
    console.log('═'.repeat(60));

    let passed = 0;
    let failed = 0;

    for (const result of this.results) {
      const status = result.passed ? '✅ PASS' : '❌ FAIL';
      const duration = (result.duration / 1000).toFixed(1);
      console.log(`\n${status}: ${result.name}`);
      console.log(`   Duration: ${duration}s, Chunks: ${result.chunks}`);
      if (result.error) {
        console.log(`   Error: ${result.error}`);
      }

      if (result.passed) passed++;
      else failed++;
    }

    console.log('\n' + '─'.repeat(60));
    console.log(`Total: ${passed} passed, ${failed} failed`);
    console.log('═'.repeat(60));

    // Exit with error code if any failed
    if (failed > 0) {
      process.exit(1);
    }
  }
}

// Run the harness
const harness = new Phase1TestHarness();
harness.runAllTests().catch((err) => {
  console.error('Harness failed:', err);
  process.exit(1);
});
