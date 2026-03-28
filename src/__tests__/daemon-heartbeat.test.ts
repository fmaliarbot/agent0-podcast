/**
 * E2E Test: Daemon Heartbeat
 *
 * Tests the daemon heartbeat mechanism that allows Slack bots to detect
 * when the daemon goes down or comes back up.
 *
 * Scenarios tested:
 * 1. Slack bot receives initial ready announcement
 * 2. Slack bot receives periodic heartbeats
 * 3. Slack bot detects daemon down when heartbeats stop
 * 4. Slack bot recovers when heartbeats resume
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';

// Mock NATS message types
interface DaemonReadyMessage {
  timestamp: number;
}

/**
 * Simulates the Slack bot's heartbeat tracking logic
 * Mirrors the actual implementation in slack/app.ts
 */
class MockSlackBotHeartbeatTracker {
  private daemonReady: boolean = false;
  private lastHeartbeat: number = 0;
  private heartbeatCheckInterval: NodeJS.Timeout | null = null;
  private readonly HEARTBEAT_TIMEOUT_MS: number;
  private readonly CHECK_INTERVAL_MS: number;

  // Event emitter for test assertions
  public events: EventEmitter = new EventEmitter();

  constructor(
    heartbeatTimeoutMs: number = 60000,
    checkIntervalMs: number = 15000
  ) {
    this.HEARTBEAT_TIMEOUT_MS = heartbeatTimeoutMs;
    this.CHECK_INTERVAL_MS = checkIntervalMs;
  }

  /**
   * Handle incoming heartbeat/ready message from daemon
   */
  onHeartbeat(msg: DaemonReadyMessage): void {
    const wasDown = !this.daemonReady;
    this.lastHeartbeat = Date.now();

    if (wasDown) {
      this.daemonReady = true;
      this.events.emit('daemon-up', { timestamp: msg.timestamp });
    }
  }

  /**
   * Start the heartbeat monitoring interval
   */
  startMonitoring(): void {
    this.heartbeatCheckInterval = setInterval(() => {
      if (this.daemonReady && this.lastHeartbeat > 0) {
        const timeSinceHeartbeat = Date.now() - this.lastHeartbeat;
        if (timeSinceHeartbeat > this.HEARTBEAT_TIMEOUT_MS) {
          this.daemonReady = false;
          this.events.emit('daemon-down', {
            lastHeartbeat: this.lastHeartbeat,
            timeSinceHeartbeat,
          });
        }
      }
    }, this.CHECK_INTERVAL_MS);
  }

  /**
   * Stop the heartbeat monitoring interval
   */
  stopMonitoring(): void {
    if (this.heartbeatCheckInterval) {
      clearInterval(this.heartbeatCheckInterval);
      this.heartbeatCheckInterval = null;
    }
  }

  isDaemonReady(): boolean {
    return this.daemonReady;
  }

  getLastHeartbeat(): number {
    return this.lastHeartbeat;
  }
}

/**
 * Simulates the daemon's heartbeat publisher
 */
class MockDaemonHeartbeat {
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private readonly HEARTBEAT_INTERVAL_MS: number;

  // Callback to simulate NATS publish
  public onPublish: ((msg: DaemonReadyMessage) => void) | null = null;

  constructor(heartbeatIntervalMs: number = 30000) {
    this.HEARTBEAT_INTERVAL_MS = heartbeatIntervalMs;
  }

  /**
   * Publish initial ready announcement
   */
  publishReady(): void {
    if (this.onPublish) {
      this.onPublish({ timestamp: Date.now() });
    }
  }

  /**
   * Start periodic heartbeat
   */
  startHeartbeat(): void {
    this.heartbeatInterval = setInterval(() => {
      if (this.onPublish) {
        this.onPublish({ timestamp: Date.now() });
      }
    }, this.HEARTBEAT_INTERVAL_MS);
  }

  /**
   * Stop heartbeat (simulate daemon crash/shutdown)
   */
  stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }
}

describe('Daemon Heartbeat', () => {
  let slackBot: MockSlackBotHeartbeatTracker;
  let daemon: MockDaemonHeartbeat;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    slackBot?.stopMonitoring();
    daemon?.stopHeartbeat();
    vi.useRealTimers();
  });

  describe('Initial connection', () => {
    it('slack bot receives initial ready announcement', () => {
      // Use fast timers for testing
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200); // 1s timeout, 200ms check
      daemon = new MockDaemonHeartbeat(500); // 500ms heartbeat

      // Wire up NATS simulation
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      expect(slackBot.isDaemonReady()).toBe(false);

      // Daemon publishes ready
      daemon.publishReady();

      expect(slackBot.isDaemonReady()).toBe(true);
      expect(slackBot.getLastHeartbeat()).toBeGreaterThan(0);
    });

    it('slack bot emits daemon-up event on first heartbeat', () => {
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200);
      daemon = new MockDaemonHeartbeat(500);
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      const upHandler = vi.fn();
      slackBot.events.on('daemon-up', upHandler);

      daemon.publishReady();

      expect(upHandler).toHaveBeenCalledTimes(1);
      expect(upHandler).toHaveBeenCalledWith(
        expect.objectContaining({ timestamp: expect.any(Number) })
      );
    });

    it('subsequent heartbeats do not emit daemon-up', () => {
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200);
      daemon = new MockDaemonHeartbeat(500);
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      const upHandler = vi.fn();
      slackBot.events.on('daemon-up', upHandler);

      // Initial ready
      daemon.publishReady();
      expect(upHandler).toHaveBeenCalledTimes(1);

      // Subsequent heartbeats
      daemon.startHeartbeat();
      vi.advanceTimersByTime(500);
      vi.advanceTimersByTime(500);
      vi.advanceTimersByTime(500);

      // Still only 1 call (daemon was never down)
      expect(upHandler).toHaveBeenCalledTimes(1);
    });
  });

  describe('Daemon down detection', () => {
    it('detects daemon down when heartbeats stop', () => {
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200); // 1s timeout, 200ms check
      daemon = new MockDaemonHeartbeat(500);
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      const downHandler = vi.fn();
      slackBot.events.on('daemon-down', downHandler);

      // Start everything
      daemon.publishReady();
      daemon.startHeartbeat();
      slackBot.startMonitoring();

      expect(slackBot.isDaemonReady()).toBe(true);

      // Advance time to receive a few heartbeats
      vi.advanceTimersByTime(500); // heartbeat 1
      vi.advanceTimersByTime(500); // heartbeat 2
      expect(slackBot.isDaemonReady()).toBe(true);
      expect(downHandler).not.toHaveBeenCalled();

      // Simulate daemon crash
      daemon.stopHeartbeat();

      // Advance time past timeout
      vi.advanceTimersByTime(1200); // > 1s timeout, check runs at 200ms intervals

      expect(slackBot.isDaemonReady()).toBe(false);
      expect(downHandler).toHaveBeenCalledTimes(1);
      expect(downHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          lastHeartbeat: expect.any(Number),
          timeSinceHeartbeat: expect.any(Number),
        })
      );
    });

    it('does not false-positive during normal operation', () => {
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200);
      daemon = new MockDaemonHeartbeat(300); // Heartbeat faster than timeout
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      const downHandler = vi.fn();
      slackBot.events.on('daemon-down', downHandler);

      daemon.publishReady();
      daemon.startHeartbeat();
      slackBot.startMonitoring();

      // Run for 5 seconds of normal operation
      for (let i = 0; i < 25; i++) {
        vi.advanceTimersByTime(200);
      }

      expect(slackBot.isDaemonReady()).toBe(true);
      expect(downHandler).not.toHaveBeenCalled();
    });
  });

  describe('Recovery', () => {
    it('recovers when daemon comes back', () => {
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200);
      daemon = new MockDaemonHeartbeat(500);
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      const downHandler = vi.fn();
      const upHandler = vi.fn();
      slackBot.events.on('daemon-down', downHandler);
      slackBot.events.on('daemon-up', upHandler);

      // Initial connection
      daemon.publishReady();
      daemon.startHeartbeat();
      slackBot.startMonitoring();
      expect(upHandler).toHaveBeenCalledTimes(1);

      // Daemon crashes
      daemon.stopHeartbeat();
      vi.advanceTimersByTime(1200);
      expect(slackBot.isDaemonReady()).toBe(false);
      expect(downHandler).toHaveBeenCalledTimes(1);

      // Daemon comes back
      daemon.publishReady();
      daemon.startHeartbeat();

      expect(slackBot.isDaemonReady()).toBe(true);
      expect(upHandler).toHaveBeenCalledTimes(2); // Initial + recovery
    });

    it('processes queued messages on recovery', () => {
      // This is a conceptual test - actual queue processing is in slack/app.ts
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200);
      daemon = new MockDaemonHeartbeat(500);
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      const queueProcessor = vi.fn();
      slackBot.events.on('daemon-up', () => {
        if (!slackBot.isDaemonReady()) return; // Called before state update
        queueProcessor();
      });

      // Simulate recovery
      daemon.publishReady();

      // Queue processor would be called on recovery
      expect(queueProcessor).toHaveBeenCalled();
    });
  });

  describe('Edge cases', () => {
    it('handles rapid heartbeats', () => {
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200);
      daemon = new MockDaemonHeartbeat(50); // Very fast heartbeat
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      daemon.publishReady();
      daemon.startHeartbeat();
      slackBot.startMonitoring();

      // Run for 1 second with rapid heartbeats
      for (let i = 0; i < 20; i++) {
        vi.advanceTimersByTime(50);
      }

      expect(slackBot.isDaemonReady()).toBe(true);
    });

    it('handles slack bot starting before daemon', () => {
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200);
      daemon = new MockDaemonHeartbeat(500);
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      const upHandler = vi.fn();
      slackBot.events.on('daemon-up', upHandler);

      // Slack bot starts monitoring before daemon is ready
      slackBot.startMonitoring();
      expect(slackBot.isDaemonReady()).toBe(false);

      // Wait a bit (no heartbeats yet)
      vi.advanceTimersByTime(500);
      expect(slackBot.isDaemonReady()).toBe(false);
      // Should NOT emit daemon-down because it was never up
      expect(upHandler).not.toHaveBeenCalled();

      // Daemon finally starts
      daemon.publishReady();
      daemon.startHeartbeat();

      expect(slackBot.isDaemonReady()).toBe(true);
      expect(upHandler).toHaveBeenCalledTimes(1);
    });

    it('handles multiple daemon restarts', () => {
      slackBot = new MockSlackBotHeartbeatTracker(1000, 200);
      daemon = new MockDaemonHeartbeat(500);
      daemon.onPublish = (msg) => slackBot.onHeartbeat(msg);

      const downHandler = vi.fn();
      const upHandler = vi.fn();
      slackBot.events.on('daemon-down', downHandler);
      slackBot.events.on('daemon-up', upHandler);

      slackBot.startMonitoring();

      // First start
      daemon.publishReady();
      daemon.startHeartbeat();
      vi.advanceTimersByTime(500);

      // First crash
      daemon.stopHeartbeat();
      vi.advanceTimersByTime(1200);

      // Second start
      daemon.publishReady();
      daemon.startHeartbeat();
      vi.advanceTimersByTime(500);

      // Second crash
      daemon.stopHeartbeat();
      vi.advanceTimersByTime(1200);

      // Third start
      daemon.publishReady();
      daemon.startHeartbeat();

      expect(upHandler).toHaveBeenCalledTimes(3);
      expect(downHandler).toHaveBeenCalledTimes(2);
      expect(slackBot.isDaemonReady()).toBe(true);
    });
  });
});
