/**
 * CodeChangeCoordinator Unit Tests
 *
 * Tests the coordinator state machine with mocked dependencies.
 * No external services (NATS, Linear, Claude) required.
 */

import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { CodeChangeCoordinator } from '../daemon/code-change-coordinator';
import type {
  CodeChangeRequest,
  CoordinatorSession,
  CoordinatorStatusUpdate,
  AppContext,
} from '../nats/types';

// Mock the dependencies
vi.mock('../daemon/multi-repo-worktree-manager', () => ({
  getMultiRepoWorktreeManager: vi.fn(() => ({
    initialize: vi.fn().mockResolvedValue(undefined),
    createWorktreeSet: vi.fn().mockResolvedValue({
      sessionId: 'test-session',
      worktrees: new Map([
        ['live-api', { path: '/tmp/worktree/live-api', branch: 'test-branch', status: 'active' }],
      ]),
    }),
    updateWorktreeStatus: vi.fn(),
    markSetCompleted: vi.fn(),
    removeWorktreeSet: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    getAvailableRepos: vi.fn().mockReturnValue(['live-api', 'live-web', 'live-os', 'pwcc', 'product-sync-service', 'collect-web', 'unified-seller-tools', 'data-dbt-airflow', 'umbrella', 'fanatics-live-ios', 'fanatics-live-android', 'sensu', 'fanatics-botnet', 'agentskills']),
  })),
}));

vi.mock('../plans', () => ({
  getApplicationFolderFromTeamName: vi.fn((team: string) => team.toLowerCase()),
}));

vi.mock('../linear', () => ({
  getLinearClient: vi.fn(() => ({
    getTeams: vi.fn().mockResolvedValue([
      { id: 'team-1', key: 'IRB', name: 'Instant Rips' },
      { id: 'team-2', key: 'LBB', name: 'Live Breaks' },
    ]),
    createTicket: vi.fn().mockResolvedValue({
      id: 'ticket-123',
      identifier: 'IRB-999',
      url: 'https://linear.app/test/IRB-999',
      title: 'Test ticket',
    }),
    addComment: vi.fn().mockResolvedValue(undefined),
    updateDescription: vi.fn().mockResolvedValue(undefined),
    getTicketByIdentifier: vi.fn().mockResolvedValue(null),
  })),
}));

describe('CodeChangeCoordinator', () => {
  let coordinator: CodeChangeCoordinator;
  let statusUpdates: CoordinatorStatusUpdate[];
  let slackPosts: Array<{ channel: string; threadTs?: string; text: string }>;
  let spawnedAgents: Array<{ session: CoordinatorSession; repo: AppContext; worktreePath: string; threadTs: string }>;

  beforeEach(async () => {
    statusUpdates = [];
    slackPosts = [];
    spawnedAgents = [];

    coordinator = new CodeChangeCoordinator({
      botId: 'test-bot',
      codingChannelId: 'C-CODING',
      linearMockMode: true,  // Skip actual Linear API calls
      onStatusUpdate: (update) => {
        statusUpdates.push(update);
      },
      onSlackPost: async (channel, threadTs, text) => {
        slackPosts.push({ channel, threadTs, text });
        return { ts: `mock-ts-${Date.now()}` };
      },
      onSpawnChildAgent: async (session, repo, worktreePath, threadTs) => {
        spawnedAgents.push({ session, repo, worktreePath, threadTs });
        return `agent-${repo}-${Date.now()}`;
      },
    });

    await coordinator.initialize();
  });

  describe('handleCodeChangeRequest', () => {
    it('creates a session with planning status', async () => {
      const request: CodeChangeRequest = {
        id: 'test-request-1',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Fix the bug in auth',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      const session = await coordinator.handleCodeChangeRequest(request);

      expect(session.id).toBe('test-request-1');
      expect(session.status).toBe('planning');
      expect(session.prompt).toBe('Fix the bug in auth');
      expect(session.childAgents).toEqual([]);
    });

    it('emits planning status update', async () => {
      const request: CodeChangeRequest = {
        id: 'test-request-2',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Add new feature',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      expect(statusUpdates.length).toBeGreaterThan(0);
      expect(statusUpdates[0].status).toBe('planning');
      expect(statusUpdates[0].coordinatorId).toBe('test-request-2');
    });

    it('stores session for lookup by ID', async () => {
      const request: CodeChangeRequest = {
        id: 'test-request-3',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test lookup',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.getSession('test-request-3');
      expect(session).toBeDefined();
      expect(session?.prompt).toBe('Test lookup');
    });

    it('stores session for lookup by thread', async () => {
      const threadTs = '9999999999.999999';
      const request: CodeChangeRequest = {
        id: 'test-request-4',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: threadTs,
        prompt: 'Test thread lookup',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.getSessionByThread(threadTs);
      expect(session).toBeDefined();
      expect(session?.id).toBe('test-request-4');
    });
  });

  describe('completePlanning', () => {
    it('transitions to awaiting_approval status', async () => {
      const request: CodeChangeRequest = {
        id: 'plan-test-1',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Add feature',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);
      statusUpdates = []; // Reset to track only completePlanning updates

      await coordinator.completePlanning('plan-test-1', {
        text: 'This is the implementation plan...',
        title: 'Add Feature Plan',
      });

      const session = coordinator.getSession('plan-test-1');
      expect(session?.status).toBe('awaiting_approval');
      expect(session?.pendingPlan?.title).toBe('Add Feature Plan');
    });

    it('emits awaiting_approval status update', async () => {
      const request: CodeChangeRequest = {
        id: 'plan-test-2',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Add feature',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);
      statusUpdates = [];

      await coordinator.completePlanning('plan-test-2', {
        text: 'Plan details...',
        title: 'Test Plan',
      });

      expect(statusUpdates.length).toBe(1);
      expect(statusUpdates[0].status).toBe('awaiting_approval');
    });

    it('throws error for non-existent session', async () => {
      await expect(
        coordinator.completePlanning('non-existent', {
          text: 'Plan',
          title: 'Title',
        })
      ).rejects.toThrow('Session not found');
    });

    it('stores summary from plan text', async () => {
      const request: CodeChangeRequest = {
        id: 'plan-test-3',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Add feature',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const longText = 'A'.repeat(300);
      await coordinator.completePlanning('plan-test-3', {
        text: longText,
        title: 'Test Plan',
      });

      const session = coordinator.getSession('plan-test-3');
      expect(session?.summary?.length).toBeLessThanOrEqual(203); // 200 + '...'
      expect(session?.summary).toContain('...');
    });
  });

  describe('handleApproval', () => {
    async function setupSessionForApproval(sessionId: string): Promise<void> {
      const request: CodeChangeRequest = {
        id: sessionId,
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Fix bug IRB-123',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);
      await coordinator.completePlanning(sessionId, {
        text: 'Implementation plan for fixing the bug...',
        title: 'Fix Bug Plan',
      });
    }

    it('transitions to aborted status when rejected', async () => {
      await setupSessionForApproval('approval-test-1');
      statusUpdates = [];

      await coordinator.handleApproval('approval-test-1', false, 'Not needed');

      const session = coordinator.getSession('approval-test-1');
      expect(session?.status).toBe('aborted');
    });

    it('emits aborted status update when rejected', async () => {
      await setupSessionForApproval('approval-test-2');
      statusUpdates = [];

      await coordinator.handleApproval('approval-test-2', false);

      const abortedUpdate = statusUpdates.find(u => u.status === 'aborted');
      expect(abortedUpdate).toBeDefined();
    });

    it('throws error for non-existent session', async () => {
      await expect(
        coordinator.handleApproval('non-existent', true)
      ).rejects.toThrow('Session not found');
    });

    it('ignores duplicate approval for already-executing session', async () => {
      await setupSessionForApproval('duplicate-approval-test');

      // First approval should succeed
      await coordinator.handleApproval('duplicate-approval-test', true);

      const session = coordinator.getSession('duplicate-approval-test');
      expect(session?.status).toBe('executing');

      // Reset status updates to track only the second approval
      statusUpdates = [];

      // Second approval should be ignored (not throw, just return early)
      await coordinator.handleApproval('duplicate-approval-test', true);

      // Status should still be executing (not changed)
      expect(session?.status).toBe('executing');

      // No new status updates should have been emitted
      // (If duplicate was processed, it would emit executing again or cause errors)
      const executingUpdates = statusUpdates.filter(u => u.status === 'executing');
      expect(executingUpdates.length).toBe(0);
    });

    it('ignores duplicate rejection for already-executing session', async () => {
      await setupSessionForApproval('duplicate-reject-test');

      // First approval should succeed
      await coordinator.handleApproval('duplicate-reject-test', true);

      const session = coordinator.getSession('duplicate-reject-test');
      expect(session?.status).toBe('executing');

      // Reset status updates
      statusUpdates = [];

      // Rejection after execution should be ignored
      await coordinator.handleApproval('duplicate-reject-test', false);

      // Status should still be executing (not changed to aborted)
      expect(session?.status).toBe('executing');
    });
  });

  describe('abortSession', () => {
    it('transitions to aborted status', async () => {
      const request: CodeChangeRequest = {
        id: 'abort-test-1',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test abort',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      await coordinator.abortSession('abort-test-1', 'User requested abort');

      const session = coordinator.getSession('abort-test-1');
      expect(session?.status).toBe('aborted');
    });

    it('emits aborted status update', async () => {
      const request: CodeChangeRequest = {
        id: 'abort-test-2',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test abort',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);
      statusUpdates = [];

      await coordinator.abortSession('abort-test-2', 'Cancelled');

      const abortedUpdate = statusUpdates.find(u => u.status === 'aborted');
      expect(abortedUpdate).toBeDefined();
    });
  });

  describe('getStatus', () => {
    it('returns correct status summary', async () => {
      // Create multiple sessions in different states
      const request1: CodeChangeRequest = {
        id: 'status-test-1',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1111111111.111111',
        prompt: 'Test 1',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      const request2: CodeChangeRequest = {
        id: 'status-test-2',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '2222222222.222222',
        prompt: 'Test 2',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request1);
      await coordinator.handleCodeChangeRequest(request2);
      await coordinator.completePlanning('status-test-2', {
        text: 'Plan',
        title: 'Title',
      });

      const status = coordinator.getStatus();

      expect(status.total).toBe(2);
      expect(status.byStatus.planning).toBe(1);
      expect(status.byStatus.awaiting_approval).toBe(1);
    });
  });

  describe('findSessionByPrefix', () => {
    it('finds session by ID prefix', async () => {
      const request: CodeChangeRequest = {
        id: 'abcd1234-full-uuid-here',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test prefix',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.findSessionByPrefix('abcd1234');
      expect(session).toBeDefined();
      expect(session?.id).toBe('abcd1234-full-uuid-here');
    });

    it('returns undefined for non-matching prefix', async () => {
      const session = coordinator.findSessionByPrefix('nonexistent');
      expect(session).toBeUndefined();
    });
  });

  describe('extractTicketIdentifier', () => {
    it('extracts ticket from prompt', () => {
      const ticket = coordinator.extractTicketIdentifier('Fix the bug in IRB-123');
      expect(ticket).toBe('IRB-123');
    });

    it('extracts ticket with different team prefix', () => {
      const ticket = coordinator.extractTicketIdentifier('Implement LBB-456 feature');
      expect(ticket).toBe('LBB-456');
    });

    it('returns null when no ticket found', () => {
      const ticket = coordinator.extractTicketIdentifier('Fix the bug');
      expect(ticket).toBeNull();
    });

    it('extracts first ticket when multiple present', () => {
      const ticket = coordinator.extractTicketIdentifier('Link IRB-123 to MKT-456');
      expect(ticket).toBe('IRB-123');
    });
  });

  describe('handleChildAgentComplete', () => {
    it('updates child agent status on success', async () => {
      const request: CodeChangeRequest = {
        id: 'child-test-1',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test child completion',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      // Manually add a child agent to the session
      const session = coordinator.getSession('child-test-1');
      if (session) {
        session.childAgents.push({
          repo: 'live-api',
          agentId: 'agent-1',
          threadTs: 'thread-1',
          worktreePath: '/tmp/worktree',
          branchName: 'feature-branch',
          status: 'running',
        });
      }

      await coordinator.handleChildAgentComplete({
        sessionId: 'child-test-1',
        repo: 'live-api',
        success: true,
        prUrl: 'https://github.com/test/repo/pull/1',
      });

      const updatedSession = coordinator.getSession('child-test-1');
      const child = updatedSession?.childAgents.find(c => c.repo === 'live-api');
      expect(child?.status).toBe('completed');
      expect(child?.prUrl).toBe('https://github.com/test/repo/pull/1');
    });

    it('updates child agent status on failure', async () => {
      const request: CodeChangeRequest = {
        id: 'child-test-2',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test child failure',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.getSession('child-test-2');
      if (session) {
        session.childAgents.push({
          repo: 'live-api',
          agentId: 'agent-1',
          threadTs: 'thread-1',
          worktreePath: '/tmp/worktree',
          branchName: 'feature-branch',
          status: 'running',
        });
      }

      await coordinator.handleChildAgentComplete({
        sessionId: 'child-test-2',
        repo: 'live-api',
        success: false,
        error: 'Build failed',
      });

      const updatedSession = coordinator.getSession('child-test-2');
      const child = updatedSession?.childAgents.find(c => c.repo === 'live-api');
      expect(child?.status).toBe('failed');
      expect(child?.error).toBe('Build failed');
    });

    it('emits status update with prUrl in childAgents (not top-level)', async () => {
      const request: CodeChangeRequest = {
        id: 'child-test-pr-1',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test PR in childAgents',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.getSession('child-test-pr-1');
      if (session) {
        session.childAgents.push({
          repo: 'live-api',
          agentId: 'agent-1',
          threadTs: 'thread-1',
          worktreePath: '/tmp/worktree',
          branchName: 'feature-branch',
          status: 'running',
        });
      }

      statusUpdates = [];

      await coordinator.handleChildAgentComplete({
        sessionId: 'child-test-pr-1',
        repo: 'live-api',
        success: true,
        prUrl: 'https://github.com/fanatics-live/live-api/pull/123',
      });

      // Find the status update after child completion
      const updateWithPr = statusUpdates.find(u =>
        u.childAgents?.some(c => c.prUrl)
      );

      expect(updateWithPr).toBeDefined();
      expect(updateWithPr?.childAgents?.[0].prUrl).toBe('https://github.com/fanatics-live/live-api/pull/123');
      // Top-level prUrl should NOT be set (this was the bug)
      expect((updateWithPr as any).prUrl).toBeUndefined();
    });

    it('completes session when all child agents finish with PRs', async () => {
      const request: CodeChangeRequest = {
        id: 'child-test-pr-2',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test multi-child completion',
        repos: ['live-api', 'live-web'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.getSession('child-test-pr-2');
      if (session) {
        session.status = 'executing';
        session.childAgents.push(
          {
            repo: 'live-api',
            agentId: 'agent-1',
            threadTs: 'thread-1',
            worktreePath: '/tmp/worktree/live-api',
            branchName: 'feature-branch',
            status: 'running',
          },
          {
            repo: 'live-web',
            agentId: 'agent-2',
            threadTs: 'thread-2',
            worktreePath: '/tmp/worktree/live-web',
            branchName: 'feature-branch',
            status: 'running',
          }
        );
      }

      // Complete first child
      await coordinator.handleChildAgentComplete({
        sessionId: 'child-test-pr-2',
        repo: 'live-api',
        success: true,
        prUrl: 'https://github.com/fanatics-live/live-api/pull/100',
      });

      // Session should still be executing
      expect(coordinator.getSession('child-test-pr-2')?.status).toBe('executing');

      // Complete second child
      await coordinator.handleChildAgentComplete({
        sessionId: 'child-test-pr-2',
        repo: 'live-web',
        success: true,
        prUrl: 'https://github.com/fanatics-live/live-web/pull/101',
      });

      // Session should now be completed
      const finalSession = coordinator.getSession('child-test-pr-2');
      expect(finalSession?.status).toBe('completed');

      // Both child agents should have PR URLs
      expect(finalSession?.childAgents.find(c => c.repo === 'live-api')?.prUrl)
        .toBe('https://github.com/fanatics-live/live-api/pull/100');
      expect(finalSession?.childAgents.find(c => c.repo === 'live-web')?.prUrl)
        .toBe('https://github.com/fanatics-live/live-web/pull/101');
    });

    it('completes session even when child agent has no PR', async () => {
      const request: CodeChangeRequest = {
        id: 'child-test-no-pr',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test completion without PR',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.getSession('child-test-no-pr');
      if (session) {
        session.status = 'executing';
        session.childAgents.push({
          repo: 'live-api',
          agentId: 'agent-1',
          threadTs: 'thread-1',
          worktreePath: '/tmp/worktree',
          branchName: 'feature-branch',
          status: 'running',
        });
      }

      // Complete without PR URL
      await coordinator.handleChildAgentComplete({
        sessionId: 'child-test-no-pr',
        repo: 'live-api',
        success: true,
      });

      const finalSession = coordinator.getSession('child-test-no-pr');
      expect(finalSession?.status).toBe('completed');
      expect(finalSession?.childAgents[0].prUrl).toBeUndefined();
    });
  });

  describe('status update PR URL handling', () => {
    it('childAgents array contains prUrl field after completion', async () => {
      const request: CodeChangeRequest = {
        id: 'status-pr-test',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test status update',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.getSession('status-pr-test');
      if (session) {
        session.status = 'executing';
        session.childAgents.push({
          repo: 'live-api',
          agentId: 'agent-1',
          threadTs: 'thread-1',
          worktreePath: '/tmp/worktree',
          branchName: 'feature-branch',
          status: 'running',
        });
      }

      statusUpdates = [];

      await coordinator.handleChildAgentComplete({
        sessionId: 'status-pr-test',
        repo: 'live-api',
        success: true,
        prUrl: 'https://github.com/fanatics-live/live-api/pull/999',
      });

      // Get the completed status update
      const completedUpdate = statusUpdates.find(u => u.status === 'completed');
      expect(completedUpdate).toBeDefined();

      // PR URL should be in childAgents, not top-level
      expect(completedUpdate?.childAgents).toBeDefined();
      expect(completedUpdate?.childAgents?.length).toBe(1);
      expect(completedUpdate?.childAgents?.[0].prUrl).toBe('https://github.com/fanatics-live/live-api/pull/999');
    });

    it('can check for PR presence using childAgents.some()', async () => {
      const request: CodeChangeRequest = {
        id: 'status-check-test',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test PR presence check',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.getSession('status-check-test');
      if (session) {
        session.status = 'executing';
        session.childAgents.push({
          repo: 'live-api',
          agentId: 'agent-1',
          threadTs: 'thread-1',
          worktreePath: '/tmp/worktree',
          branchName: 'feature-branch',
          status: 'running',
        });
      }

      statusUpdates = [];

      // Complete WITH a PR
      await coordinator.handleChildAgentComplete({
        sessionId: 'status-check-test',
        repo: 'live-api',
        success: true,
        prUrl: 'https://github.com/fanatics-live/live-api/pull/888',
      });

      const completedUpdate = statusUpdates.find(u => u.status === 'completed');

      // This is how the Slack handler checks for PRs
      const hasPr = completedUpdate?.childAgents?.some(c => c.prUrl);
      expect(hasPr).toBe(true);
    });

    it('detects missing PR using childAgents.some()', async () => {
      const request: CodeChangeRequest = {
        id: 'status-no-pr-test',
        botId: 'slack-bot',
        slackUserId: 'U123',
        slackUserName: 'Test User',
        slackChannel: 'C-GENERAL',
        slackThreadTs: '1234567890.123456',
        prompt: 'Test no PR detection',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      await coordinator.handleCodeChangeRequest(request);

      const session = coordinator.getSession('status-no-pr-test');
      if (session) {
        session.status = 'executing';
        session.childAgents.push({
          repo: 'live-api',
          agentId: 'agent-1',
          threadTs: 'thread-1',
          worktreePath: '/tmp/worktree',
          branchName: 'feature-branch',
          status: 'running',
        });
      }

      statusUpdates = [];

      // Complete WITHOUT a PR
      await coordinator.handleChildAgentComplete({
        sessionId: 'status-no-pr-test',
        repo: 'live-api',
        success: true,
      });

      const completedUpdate = statusUpdates.find(u => u.status === 'completed');

      // This is how the Slack handler checks for PRs
      const hasPr = completedUpdate?.childAgents?.some(c => c.prUrl);
      expect(hasPr).toBe(false);
    });
  });
});
