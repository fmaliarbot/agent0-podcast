/**
 * E2E Test: Investigation Followup After Restart
 *
 * This test simulates the full flow:
 * 1. User starts an investigation
 * 2. Investigation completes, metadata stored with slackThreadTs
 * 3. Daemon restarts (clears in-memory state)
 * 4. User sends followup in same thread
 * 5. Followup is routed correctly via findSessionByThread
 *
 * Mocks: NATS, Claude CLI, filesystem (uses temp dir)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';

// Import the session lookup functions we're testing
import {
  findSession,
  findSessionByThread,
  getSessionsDir,
} from '../daemon/session-lookup';
import type { InvestigationMetadata, CodingSessionMetadata } from '../nats/types';

// Mock types
interface MockInvestigationRequest {
  id: string;
  botId: string;
  slackUserId: string;
  slackUserName: string;
  slackChannel: string;
  slackThreadTs: string;
  app: string;
  prompt: string;
  createdAt: string;
}

interface MockFollowupRequest {
  id: string;
  botId: string;
  prompt: string;
  slackChannel: string;
  slackThreadTs: string;
  slackUserId: string;
}

/**
 * Simulates the daemon's investigation handling logic
 */
class MockDaemon {
  private worktreeBasePath: string;
  private activeInvestigations: Map<string, { worktreeId: string; botId: string }> = new Map();

  constructor(worktreeBasePath: string) {
    this.worktreeBasePath = worktreeBasePath;
  }

  /**
   * Simulate handling an investigation request
   * This mirrors the logic in daemon/index.ts handleInvestigationRequest
   */
  async handleInvestigation(request: MockInvestigationRequest): Promise<void> {
    const shortId = request.id.substring(0, 8);

    // Track in memory (like the real daemon does)
    this.activeInvestigations.set(request.id, {
      worktreeId: shortId,
      botId: request.botId,
    });

    // Simulate Claude completing the investigation
    // In reality, this happens after Claude finishes
    await this.onInvestigationComplete(request, shortId);
  }

  /**
   * Simulate investigation completion - writes metadata
   * This mirrors the completion handler in daemon/index.ts
   */
  private async onInvestigationComplete(
    request: MockInvestigationRequest,
    shortId: string
  ): Promise<void> {
    // Create metadata directory (the fix: investigations get their own dir)
    const metadataDir = path.join(this.worktreeBasePath, 'sessions', `investigation-${shortId}`);
    fs.mkdirSync(metadataDir, { recursive: true });

    // Write metadata with slackThreadTs (the key fix)
    const metadata: InvestigationMetadata = {
      type: 'investigation',
      sessionId: request.id,
      shortId,
      botId: request.botId,
      slackThreadTs: request.slackThreadTs,
      slackChannel: request.slackChannel,
      coordinators: [],
      activeCoordinatorId: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };

    fs.writeFileSync(
      path.join(metadataDir, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );
  }

  /**
   * Simulate daemon restart - clears in-memory state
   */
  restart(): void {
    this.activeInvestigations.clear();
  }

  /**
   * Check if investigation is in memory
   */
  hasInMemory(sessionId: string): boolean {
    return this.activeInvestigations.has(sessionId);
  }
}

/**
 * Simulates the Slack bot's session lookup logic
 */
class MockSlackBot {
  /**
   * Simulate looking up a session by thread timestamp
   * This mirrors the lookupSession logic in slack/app.ts
   */
  async lookupSessionByThread(threadTs: string): Promise<{
    found: boolean;
    type?: string;
    sessionId?: string;
    slackThreadTs?: string;
  }> {
    const result = await findSessionByThread(threadTs);

    if (!result) {
      return { found: false };
    }

    const metadata = result.metadata;
    if (metadata.type === 'investigation') {
      const inv = metadata as InvestigationMetadata;
      return {
        found: true,
        type: 'investigation',
        sessionId: inv.sessionId,
        slackThreadTs: inv.slackThreadTs,
      };
    }

    return { found: false };
  }

  /**
   * Simulate routing a followup message
   * Returns true if routed as followup, false if treated as new investigation
   */
  async routeMessage(
    threadTs: string | undefined,
    messageText: string
  ): Promise<{ isFollowup: boolean; sessionId?: string }> {
    if (!threadTs) {
      return { isFollowup: false };
    }

    const session = await this.lookupSessionByThread(threadTs);

    if (session.found && session.sessionId) {
      return { isFollowup: true, sessionId: session.sessionId };
    }

    return { isFollowup: false };
  }
}

describe('Investigation Followup E2E', () => {
  let testBaseDir: string;
  let testWorktreeDir: string;
  let mockDaemon: MockDaemon;
  let mockSlackBot: MockSlackBot;
  let originalEnv: string | undefined;

  beforeEach(() => {
    // Create temp directory structure
    testBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent0-e2e-test-'));
    testWorktreeDir = path.join(testBaseDir, 'sessions');
    fs.mkdirSync(testWorktreeDir, { recursive: true });

    // Set env for session-lookup functions
    originalEnv = process.env.WORKTREE_BASE_PATH;
    process.env.WORKTREE_BASE_PATH = testBaseDir;

    // Initialize mocks
    mockDaemon = new MockDaemon(testBaseDir);
    mockSlackBot = new MockSlackBot();
  });

  afterEach(() => {
    // Restore env
    if (originalEnv !== undefined) {
      process.env.WORKTREE_BASE_PATH = originalEnv;
    } else {
      delete process.env.WORKTREE_BASE_PATH;
    }

    // Cleanup
    fs.rmSync(testBaseDir, { recursive: true, force: true });
  });

  describe('Full investigation lifecycle', () => {
    it('followup works after daemon restart', async () => {
      // === STEP 1: User starts investigation ===
      const investigationId = uuidv4();
      const slackThreadTs = '1706400000.123456';
      const slackChannel = 'C12345TEST';

      const request: MockInvestigationRequest = {
        id: investigationId,
        botId: 'bot1',
        slackUserId: 'U12345',
        slackUserName: 'testuser',
        slackChannel,
        slackThreadTs,
        app: 'live-api',
        prompt: 'Why is the checkout slow?',
        createdAt: new Date().toISOString(),
      };

      // Daemon handles the investigation
      await mockDaemon.handleInvestigation(request);

      // Verify metadata was written
      const shortId = investigationId.substring(0, 8);
      const metadataPath = path.join(testWorktreeDir, `investigation-${shortId}`, '.agent0.json');
      expect(fs.existsSync(metadataPath)).toBe(true);

      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'));
      expect(metadata.type).toBe('investigation');
      expect(metadata.sessionId).toBe(investigationId);
      expect(metadata.slackThreadTs).toBe(slackThreadTs);

      // Verify daemon has it in memory
      expect(mockDaemon.hasInMemory(investigationId)).toBe(true);

      // === STEP 2: Simulate daemon restart ===
      mockDaemon.restart();

      // Verify daemon no longer has it in memory
      expect(mockDaemon.hasInMemory(investigationId)).toBe(false);

      // === STEP 3: User sends followup in same thread ===
      const routeResult = await mockSlackBot.routeMessage(
        slackThreadTs,
        'What about the database queries?'
      );

      // === STEP 4: Verify followup is routed correctly ===
      expect(routeResult.isFollowup).toBe(true);
      expect(routeResult.sessionId).toBe(investigationId);
    });

    it('followup fails without slackThreadTs in metadata (documents old bug)', async () => {
      // Simulate OLD behavior where slackThreadTs wasn't stored
      const investigationId = uuidv4();
      const shortId = investigationId.substring(0, 8);
      const slackThreadTs = '1706400001.654321';

      // Create metadata directory
      const metadataDir = path.join(testWorktreeDir, `investigation-${shortId}`);
      fs.mkdirSync(metadataDir, { recursive: true });

      // Write metadata WITHOUT slackThreadTs (the old bug)
      const metadata = {
        type: 'investigation',
        sessionId: investigationId,
        shortId,
        botId: 'bot1',
        // slackThreadTs is MISSING - this was the bug
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // Try to route followup
      const routeResult = await mockSlackBot.routeMessage(
        slackThreadTs,
        'Follow up question'
      );

      // Without slackThreadTs, followup is NOT routed correctly
      expect(routeResult.isFollowup).toBe(false);
      expect(routeResult.sessionId).toBeUndefined();
    });

    it('multiple investigations can coexist with separate metadata', async () => {
      const investigations = [
        { id: uuidv4(), threadTs: '1706400010.111111', channel: 'C001' },
        { id: uuidv4(), threadTs: '1706400020.222222', channel: 'C002' },
        { id: uuidv4(), threadTs: '1706400030.333333', channel: 'C003' },
      ];

      // Start all investigations
      for (const inv of investigations) {
        await mockDaemon.handleInvestigation({
          id: inv.id,
          botId: 'bot1',
          slackUserId: 'U12345',
          slackUserName: 'testuser',
          slackChannel: inv.channel,
          slackThreadTs: inv.threadTs,
          app: 'live-api',
          prompt: `Investigation ${inv.id}`,
          createdAt: new Date().toISOString(),
        });
      }

      // Restart daemon
      mockDaemon.restart();

      // Verify each followup routes to correct investigation
      for (const inv of investigations) {
        const result = await mockSlackBot.routeMessage(inv.threadTs, 'followup');
        expect(result.isFollowup).toBe(true);
        expect(result.sessionId).toBe(inv.id);
      }
    });

    it('findSession works by sessionId after restart', async () => {
      const investigationId = uuidv4();
      const slackThreadTs = '1706400040.444444';

      await mockDaemon.handleInvestigation({
        id: investigationId,
        botId: 'bot1',
        slackUserId: 'U12345',
        slackUserName: 'testuser',
        slackChannel: 'C12345',
        slackThreadTs,
        app: 'live-api',
        prompt: 'Test investigation',
        createdAt: new Date().toISOString(),
      });

      mockDaemon.restart();

      // Find by session ID
      const result = await findSession(investigationId);
      expect(result).toBeDefined();
      expect(result?.metadata.type).toBe('investigation');
      expect((result?.metadata as InvestigationMetadata).sessionId).toBe(investigationId);
    });
  });

  describe('Coding session followup', () => {
    it('coding session followup works with correct providerSessionId', async () => {
      const parentSessionId = 'coord-12345678';
      const codingSessionId = 'coding-abc12345';
      const shortId = 'abc12345';
      const providerSessionId = uuidv4(); // Real Claude session ID
      const slackThreadTs = '1706400050.555555';
      const repo = 'live-api';

      // Create coding session worktree with metadata
      const worktreePath = path.join(testWorktreeDir, `live-api-coding-${shortId}`);
      fs.mkdirSync(worktreePath, { recursive: true });

      const metadata: CodingSessionMetadata = {
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        providerSessionId, // Critical: the real Claude session ID
        repo,
        branch: 'agent0/test-branch',
        status: 'running',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs,
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1706400000.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // Verify findSessionByThread finds the coding session
      const result = await findSessionByThread(slackThreadTs);
      expect(result).toBeDefined();
      expect(result?.metadata.type).toBe('coding');
      expect((result?.metadata as CodingSessionMetadata).providerSessionId).toBe(providerSessionId);
    });

    it('coding session followup fails without providerSessionId (documents the bug)', async () => {
      const parentSessionId = 'coord-87654321';
      const codingSessionId = 'coding-def67890';
      const shortId = 'def67890';
      const slackThreadTs = '1706400060.666666';
      const repo = 'live-api';

      // Create coding session worktree WITHOUT providerSessionId
      const worktreePath = path.join(testWorktreeDir, `live-api-coding-${shortId}`);
      fs.mkdirSync(worktreePath, { recursive: true });

      const metadata = {
        type: 'coding',
        sessionId: codingSessionId,
        shortId,
        parentSessionId,
        provider: 'claude',
        // providerSessionId is MISSING - this was the bug
        repo,
        branch: 'agent0/test-branch',
        status: 'running',
        slackChannel: 'C-AGENT0-CODING',
        slackThreadTs,
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '1706400000.000000',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };

      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      // findSessionByThread still finds it (slackThreadTs works)
      const result = await findSessionByThread(slackThreadTs);
      expect(result).toBeDefined();

      // But providerSessionId is undefined - resume would fail
      expect((result?.metadata as CodingSessionMetadata).providerSessionId).toBeUndefined();
    });
  });

  describe('Edge cases', () => {
    it('handles investigation not found gracefully', async () => {
      const result = await mockSlackBot.routeMessage(
        '9999999999.999999', // Non-existent thread
        'Some message'
      );

      expect(result.isFollowup).toBe(false);
      expect(result.sessionId).toBeUndefined();
    });

    it('handles message without threadTs as new investigation', async () => {
      const result = await mockSlackBot.routeMessage(
        undefined, // No thread - new message
        'New investigation question'
      );

      expect(result.isFollowup).toBe(false);
    });

    it('short ID extraction works correctly', async () => {
      // Test with full UUID
      const fullUuid = 'abcd1234-5678-90ab-cdef-1234567890ab';
      const shortId = fullUuid.substring(0, 8);

      await mockDaemon.handleInvestigation({
        id: fullUuid,
        botId: 'bot1',
        slackUserId: 'U12345',
        slackUserName: 'testuser',
        slackChannel: 'C12345',
        slackThreadTs: '1706400070.777777',
        app: 'live-api',
        prompt: 'Test',
        createdAt: new Date().toISOString(),
      });

      // Verify directory uses short ID
      const metadataDir = path.join(testWorktreeDir, `investigation-${shortId}`);
      expect(fs.existsSync(metadataDir)).toBe(true);

      // Verify findSession works with full UUID
      const result = await findSession(fullUuid);
      expect(result).toBeDefined();
    });
  });
});
