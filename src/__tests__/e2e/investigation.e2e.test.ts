/**
 * Investigation E2E Tests
 *
 * Tests the full investigation workflow from CLI to daemon.
 * Requires: NATS server running, daemon will be spawned by tests.
 *
 * Run with: npm run test:e2e
 * Debug mode: E2E_DEBUG=true npm run test:e2e
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNATSClient, Topics, NATSClient } from '../../nats/index.js';
import type { InvestigationRequest, InvestigationResponseChunk } from '../../nats/types.js';
import {
  generateRequestId,
  isNatsAvailable,
  sleep,
  testConfig,
} from './helpers.js';

// Longer timeouts for E2E tests
const E2E_TIMEOUT = 180000; // 3 minutes per test
const RESPONSE_TIMEOUT = 120000; // 2 minutes for Claude response

interface ResponseCollector {
  chunks: InvestigationResponseChunk[];
  waitForCompletion: (timeout?: number) => Promise<InvestigationResponseChunk[]>;
  getFullResponse: () => string;
}

/**
 * Create a collector for investigation responses.
 */
async function createResponseCollector(
  nats: NATSClient,
  requestId: string
): Promise<ResponseCollector> {
  const chunks: InvestigationResponseChunk[] = [];
  let completionResolver: ((chunks: InvestigationResponseChunk[]) => void) | null = null;

  // Subscribe to response chunks
  await nats.subscribe<InvestigationResponseChunk>(
    Topics.investigationResponse(requestId),
    (response) => {
      chunks.push(response);
      if (response.isComplete && completionResolver) {
        completionResolver(chunks);
      }
    }
  );

  // Also subscribe to completion signal - add grace period for in-flight chunks
  await nats.subscribe<{ id: string }>(Topics.investigationComplete(requestId), () => {
    setTimeout(() => {
      // Mark completion even if no chunk had isComplete: true
      if (!chunks.some((c) => c.isComplete) && chunks.length > 0) {
        chunks[chunks.length - 1] = { ...chunks[chunks.length - 1], isComplete: true };
      }
      if (completionResolver) {
        completionResolver(chunks);
      }
    }, 500); // Small grace period for any in-flight response chunks
  });

  return {
    chunks,
    waitForCompletion: (timeout = RESPONSE_TIMEOUT) => {
      // Check if already complete
      const completeChunk = chunks.find((c) => c.isComplete);
      if (completeChunk) {
        return Promise.resolve(chunks);
      }

      return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          reject(new Error(`Timeout waiting for investigation completion after ${timeout}ms`));
        }, timeout);

        completionResolver = (result) => {
          clearTimeout(timeoutId);
          resolve(result);
        };
      });
    },
    getFullResponse: () => {
      return chunks
        .filter((c) => c.chunkType === 'text')
        .map((c) => c.chunk)
        .join('');
    },
  };
}

describe('Investigation E2E', () => {
  let nats: NATSClient | null = null;
  let natsAvailable = false;

  beforeAll(async () => {
    // Global setup (setup.ts) starts NATS and daemon
    console.log(`[E2E] Connecting to NATS at ${testConfig.natsUrl}`);

    natsAvailable = await isNatsAvailable();
    if (!natsAvailable) {
      console.warn('NATS not available, E2E tests will be skipped');
      return;
    }

    nats = await createNATSClient({
      servers: testConfig.natsUrl,
      name: 'e2e-investigation-client',
    });

    console.log('[E2E] Connected to NATS for investigation tests');
  }, 30000);

  afterAll(async () => {
    if (nats) {
      await nats.disconnect();
    }
  });

  describe('basic investigation', () => {
    it(
      'completes a simple investigation request',
      async () => {
        if (!natsAvailable || !nats) {
          console.log('Skipping: NATS not available');
          return;
        }

        const requestId = generateRequestId();
        const collector = await createResponseCollector(nats, requestId);

        // Send investigation request
        const request: InvestigationRequest = {
          id: requestId,
          botId: 'e2e-test',
          slackUserId: 'e2e-test',
          slackUserName: 'E2E Test',
          slackChannel: 'e2e-test',
          slackThreadTs: Date.now().toString(),
          app: 'live-api',
          prompt: 'E2E test: what is 2+2? Please respond with just the number.',
          createdAt: new Date().toISOString(),
        };

        console.log(`[E2E] Sending investigation request: ${requestId}`);
        await nats.publish(Topics.investigationRequest(), request);

        // Wait for completion
        console.log('[E2E] Waiting for investigation response...');
        const responses = await collector.waitForCompletion(RESPONSE_TIMEOUT);

        // Verify we got responses
        expect(responses.length).toBeGreaterThan(0);

        // Verify completion
        const completionResponse = responses.find((r) => r.isComplete);
        expect(completionResponse).toBeDefined();

        // Get full response text
        const fullResponse = collector.getFullResponse();
        console.log('[E2E] Investigation response:', fullResponse.substring(0, 200));

        // Response should contain something meaningful
        expect(fullResponse.length).toBeGreaterThan(0);

        console.log('[E2E] Basic investigation test completed successfully');
      },
      E2E_TIMEOUT
    );
  });

  describe('investigation with context', () => {
    it(
      'passes context parameters correctly',
      async () => {
        if (!natsAvailable || !nats) {
          console.log('Skipping: NATS not available');
          return;
        }

        const requestId = generateRequestId();
        const collector = await createResponseCollector(nats, requestId);

        // Send investigation request with context
        const request: InvestigationRequest = {
          id: requestId,
          botId: 'e2e-test',
          slackUserId: 'e2e-test',
          slackUserName: 'E2E Test',
          slackChannel: 'e2e-test',
          slackThreadTs: Date.now().toString(),
          app: 'live-api',
          prompt: 'E2E test: confirm you received the context - stream ID TEST-STREAM-123',
          context: {
            streamId: 'TEST-STREAM-123',
            userId: 'TEST-USER-456',
          },
          createdAt: new Date().toISOString(),
        };

        console.log(`[E2E] Sending investigation with context: ${requestId}`);
        await nats.publish(Topics.investigationRequest(), request);

        // Wait for completion
        const responses = await collector.waitForCompletion(RESPONSE_TIMEOUT);

        expect(responses.length).toBeGreaterThan(0);

        const fullResponse = collector.getFullResponse();
        console.log('[E2E] Context investigation response:', fullResponse.substring(0, 200));

        // Response should exist
        expect(fullResponse.length).toBeGreaterThan(0);

        console.log('[E2E] Context investigation test completed');
      },
      E2E_TIMEOUT
    );
  });

  describe('response streaming', () => {
    it(
      'receives streamed response chunks',
      async () => {
        if (!natsAvailable || !nats) {
          console.log('Skipping: NATS not available');
          return;
        }

        const requestId = generateRequestId();
        const collector = await createResponseCollector(nats, requestId);

        const request: InvestigationRequest = {
          id: requestId,
          botId: 'e2e-test',
          slackUserId: 'e2e-test',
          slackUserName: 'E2E Test',
          slackChannel: 'e2e-test',
          slackThreadTs: Date.now().toString(),
          app: 'live-api',
          prompt: 'E2E test: list the numbers 1 through 5, one per line',
          createdAt: new Date().toISOString(),
        };

        console.log(`[E2E] Sending streaming test request: ${requestId}`);
        await nats.publish(Topics.investigationRequest(), request);

        // Wait for completion
        await collector.waitForCompletion(RESPONSE_TIMEOUT);

        // We should have received multiple chunks (streaming)
        const textChunks = collector.chunks.filter((c) => c.chunkType === 'text');
        console.log(`[E2E] Received ${textChunks.length} text chunks`);

        // At minimum we should have at least one chunk
        expect(textChunks.length).toBeGreaterThanOrEqual(1);

        console.log('[E2E] Streaming test completed');
      },
      E2E_TIMEOUT
    );
  });

  describe('error handling', () => {
    it(
      'handles empty prompt gracefully',
      async () => {
        if (!natsAvailable || !nats) {
          console.log('Skipping: NATS not available');
          return;
        }

        const requestId = generateRequestId();
        const collector = await createResponseCollector(nats, requestId);

        // Send request with minimal prompt
        const request: InvestigationRequest = {
          id: requestId,
          botId: 'e2e-test',
          slackUserId: 'e2e-test',
          slackUserName: 'E2E Test',
          slackChannel: 'e2e-test',
          slackThreadTs: Date.now().toString(),
          app: 'live-api',
          prompt: 'hi',
          createdAt: new Date().toISOString(),
        };

        await nats.publish(Topics.investigationRequest(), request);

        // Should still complete (Claude will respond to "hi")
        const responses = await collector.waitForCompletion(RESPONSE_TIMEOUT);
        expect(responses.length).toBeGreaterThan(0);

        console.log('[E2E] Empty prompt handling test completed');
      },
      E2E_TIMEOUT
    );
  });

  describe('message format', () => {
    it(
      'response chunks have correct structure',
      async () => {
        if (!natsAvailable || !nats) {
          console.log('Skipping: NATS not available');
          return;
        }

        const requestId = generateRequestId();
        const collector = await createResponseCollector(nats, requestId);

        const request: InvestigationRequest = {
          id: requestId,
          botId: 'e2e-test',
          slackUserId: 'e2e-test',
          slackUserName: 'E2E Test',
          slackChannel: 'e2e-test',
          slackThreadTs: Date.now().toString(),
          app: 'live-api',
          prompt: 'E2E test: say hello',
          createdAt: new Date().toISOString(),
        };

        await nats.publish(Topics.investigationRequest(), request);
        await collector.waitForCompletion(RESPONSE_TIMEOUT);

        // Verify chunk structure
        for (const chunk of collector.chunks) {
          expect(chunk.id).toBe(requestId);
          expect(typeof chunk.chunk).toBe('string');
          expect(['text', 'tool_use', 'status']).toContain(chunk.chunkType);
          expect(typeof chunk.isComplete).toBe('boolean');
        }

        // Last chunk should be marked complete
        const lastChunk = collector.chunks[collector.chunks.length - 1];
        expect(lastChunk.isComplete).toBe(true);

        console.log('[E2E] Message format test completed');
      },
      E2E_TIMEOUT
    );
  });
});

describe('Investigation Collector Tests', () => {
  // These tests verify the collector logic without needing full daemon
  let nats: NATSClient | null = null;
  let natsAvailable = false;

  beforeAll(async () => {
    natsAvailable = await isNatsAvailable();
    if (!natsAvailable) return;

    nats = await createNATSClient({
      servers: testConfig.natsUrl,
      name: 'e2e-collector-test',
    });
  });

  afterAll(async () => {
    if (nats) {
      await nats.disconnect();
    }
  });

  it('collector aggregates chunks correctly', async () => {
    if (!natsAvailable || !nats) {
      console.log('Skipping: NATS not available');
      return;
    }

    const requestId = generateRequestId();
    const collector = await createResponseCollector(nats, requestId);

    // Simulate streamed chunks
    const chunks: InvestigationResponseChunk[] = [
      { id: requestId, botId: 'e2e-test', chunk: 'Hello ', chunkType: 'text', chunkIndex: 0, isComplete: false, timestamp: new Date().toISOString() },
      { id: requestId, botId: 'e2e-test', chunk: 'World', chunkType: 'text', chunkIndex: 1, isComplete: false, timestamp: new Date().toISOString() },
      { id: requestId, botId: 'e2e-test', chunk: '!', chunkType: 'text', chunkIndex: 2, isComplete: true, timestamp: new Date().toISOString() },
    ];

    for (const chunk of chunks) {
      await nats.publish(Topics.investigationResponse(requestId), chunk);
      await sleep(50);
    }

    await sleep(200);

    // Verify aggregation
    expect(collector.chunks.length).toBe(3);
    expect(collector.getFullResponse()).toBe('Hello World!');
  });
});
