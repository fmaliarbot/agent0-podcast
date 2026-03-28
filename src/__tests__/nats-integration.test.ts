/**
 * NATS Integration Tests
 *
 * These tests require a running NATS server.
 * Set NATS_URL environment variable or skip tests will be skipped.
 *
 * Run with: npm run test:integration
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createNATSClient, Topics, NATSClient } from '../nats/index.js';
import type { CodeChangeRequest, CoordinatorStatusUpdate } from '../nats/types.js';
import { v4 as uuidv4 } from 'uuid';

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';

// Skip all tests if NATS is not available
const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

describe('NATS Integration Tests', () => {
  let nats: NATSClient | null = null;
  let natsAvailable = false;

  beforeAll(async () => {
    try {
      nats = await createNATSClient({
        servers: NATS_URL,
        name: 'test-client',
      });
      natsAvailable = true;
    } catch (error) {
      console.warn('NATS not available, skipping integration tests');
      natsAvailable = false;
    }
  }, 10000);

  afterAll(async () => {
    if (nats) {
      await nats.disconnect();
    }
  });

  describe('connection', () => {
    it('connects to NATS server', () => {
      if (!natsAvailable) {
        console.log('Skipping: NATS not available');
        return;
      }
      expect(nats).not.toBeNull();
    });
  });

  describe('publish/subscribe', () => {
    it('publishes and receives messages', async () => {
      if (!natsAvailable || !nats) {
        console.log('Skipping: NATS not available');
        return;
      }

      const testTopic = `test.pubsub.${Date.now()}`;
      const testMessage = { data: 'hello', timestamp: Date.now() };
      let receivedMessage: any = null;

      // Subscribe first
      await nats.subscribe(testTopic, (msg: any) => {
        receivedMessage = msg;
      });

      // Small delay to ensure subscription is active
      await new Promise((r) => setTimeout(r, 100));

      // Publish
      await nats.publish(testTopic, testMessage);

      // Wait for message
      await new Promise((r) => setTimeout(r, 200));

      expect(receivedMessage).not.toBeNull();
      expect(receivedMessage?.data).toBe('hello');
    });
  });

  describe('code change message flow', () => {
    it('publishes CodeChangeRequest and receives status updates', async () => {
      if (!natsAvailable || !nats) {
        console.log('Skipping: NATS not available');
        return;
      }

      const requestId = uuidv4();
      const statusUpdates: CoordinatorStatusUpdate[] = [];

      // Subscribe to status updates
      await nats.subscribe<CoordinatorStatusUpdate>(
        Topics.codeChangeCoordinatorStatus(requestId),
        (status) => {
          statusUpdates.push(status);
        }
      );

      await new Promise((r) => setTimeout(r, 100));

      // Simulate a status update (normally from daemon)
      const mockStatus: CoordinatorStatusUpdate = {
        coordinatorId: requestId,
        botId: 'test',
        status: 'planning',
        timestamp: new Date().toISOString(),
      };

      await nats.publish(Topics.codeChangeCoordinatorStatus(requestId), mockStatus);

      await new Promise((r) => setTimeout(r, 200));

      expect(statusUpdates.length).toBeGreaterThan(0);
      expect(statusUpdates[0].status).toBe('planning');
    });

    it('handles multiple status transitions', async () => {
      if (!natsAvailable || !nats) {
        console.log('Skipping: NATS not available');
        return;
      }

      const requestId = uuidv4();
      const statusUpdates: string[] = [];

      await nats.subscribe<CoordinatorStatusUpdate>(
        Topics.codeChangeCoordinatorStatus(requestId),
        (status) => {
          statusUpdates.push(status.status);
        }
      );

      await new Promise((r) => setTimeout(r, 100));

      // Simulate status progression
      const statuses = ['planning', 'awaiting_approval', 'executing', 'completed'];
      for (const status of statuses) {
        await nats.publish(Topics.codeChangeCoordinatorStatus(requestId), {
          coordinatorId: requestId,
          botId: 'test',
          status,
          timestamp: new Date().toISOString(),
        });
        await new Promise((r) => setTimeout(r, 50));
      }

      await new Promise((r) => setTimeout(r, 200));

      expect(statusUpdates).toContain('planning');
      expect(statusUpdates).toContain('completed');
    });
  });

  describe('topics', () => {
    it('generates correct topic names', () => {
      expect(Topics.codeChangeRequest()).toBe('agent0.codechange.request');
      expect(Topics.codeChangeCoordinatorStatus('abc-123')).toBe('agent0.codechange.abc-123.coordinator');
      expect(Topics.codeChangeApproval('abc-123')).toBe('agent0.codechange.abc-123.approval');
    });
  });
});
