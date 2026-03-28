import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// Common test data for Slack fields
const slackFields = {
  slackUserId: 'U123',
  slackUserName: 'testuser',
  slackChannel: 'C123',
  slackThreadTs: '1234567890.123456',
};

// Mock external dependencies - these must not reference variables
vi.mock('dotenv/config', () => ({}));
vi.mock('../utils', () => ({
  initSecrets: vi.fn().mockResolvedValue(undefined),
}));

// Store mocks in a way that survives hoisting
const mocks = {
  natsClient: {
    subscribe: vi.fn().mockResolvedValue(undefined),
    publish: vi.fn().mockResolvedValue(undefined),
    request: vi.fn().mockResolvedValue({ memoryContext: null, resultCount: 0, durationMs: 0 }),
    requestMany: vi.fn().mockResolvedValue([]),
    respondTo: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
  },
  sessionManager: {
    initialize: vi.fn().mockResolvedValue(undefined),
    acquire: vi.fn().mockResolvedValue({ id: 'wt-123', path: '/repos/sessions/test', branch: 'test-branch' }),
    acquireForInvestigation: vi.fn().mockResolvedValue({ id: 'wt-inv-123', path: '/repos/sessions/investigation-test', branch: 'main' }),
    ensureReposOnDefaultBranch: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    createPlansWorktree: vi.fn().mockResolvedValue('/repos/sessions/plans-abc12345'),
    getStatus: vi.fn().mockReturnValue({ available: 5, total: 10 }),
    shutdown: vi.fn().mockResolvedValue(undefined),
  },
  claudeRunner: Object.assign(new EventEmitter(), {
    provider: 'claude',
    startSession: vi.fn().mockResolvedValue(undefined),
    resumeSession: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
    isRunning: vi.fn().mockReturnValue(false),
    getActiveCount: vi.fn().mockReturnValue(0),
    shutdown: vi.fn().mockResolvedValue(undefined),
    getSessionInfo: vi.fn(),
  }),
  coordinator: {
    initialize: vi.fn().mockResolvedValue(undefined),
    handleCodeChangeRequest: vi.fn().mockResolvedValue({ id: 'coord-123', status: 'planning' }),
    handleApproval: vi.fn().mockResolvedValue(undefined),
    completePlanning: vi.fn().mockResolvedValue(undefined),
    handleChildAgentComplete: vi.fn().mockResolvedValue(undefined),
    getSession: vi.fn(),
    findSessionByPrefix: vi.fn(),
    createReplaySession: vi.fn(),
    updateSession: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
  },
  findSession: vi.fn(),
  findAllSessions: vi.fn().mockResolvedValue([]),
  findCodingSession: vi.fn(),
  updateSessionMetadata: vi.fn(),
};

vi.mock('../nats', () => ({
  createNATSClient: vi.fn().mockImplementation(() => Promise.resolve(mocks.natsClient)),
  NATSClient: vi.fn(),
  Topics: {
    investigationRequest: vi.fn(() => 'agent0.investigation.request'),
    investigationResponse: vi.fn((id: string) => `agent0.investigation.${id}.response`),
    investigationComplete: vi.fn((id: string) => `agent0.investigation.${id}.complete`),
    investigationFollowupAll: vi.fn(() => 'agent0.investigation.*.followup'),
    investigationStatus: vi.fn(() => 'agent0.investigation.status'),
    botnetRequest: vi.fn(() => 'agent0.botnet.request'),
    botnetResponse: vi.fn((id: string) => `agent0.botnet.${id}.response`),
    botnetCommandAll: vi.fn(() => 'agent0.botnet.command.all'),
    botnetCommandHost: vi.fn((id: string) => `agent0.botnet.command.${id}`),
    botnetStatus: vi.fn(() => 'agent0.botnet.status'),
    codeChangeRequest: vi.fn(() => 'agent0.codechange.request'),
    codeChangeApprovalAll: vi.fn(() => 'agent0.codechange.*.approval'),
    codeChangeCoordinatorStatus: vi.fn((id: string) => `agent0.codechange.${id}.status`),
    codeChangeChildAgentResponse: vi.fn((id: string, repo: string) => `agent0.codechange.${id}.${repo}.response`),
    replayRequest: vi.fn(() => 'agent0.replay.request'),
    replayResponse: vi.fn((id: string) => `agent0.replay.${id}.response`),
    sessionFollowupAll: vi.fn(() => 'agent0.session.*.followup'),
    sessionResponse: vi.fn((id: string) => `agent0.session.${id}.response`),
    // New session lookup topics
    daemonReady: vi.fn(() => 'agent0.daemon.ready'),
    sessionLookup: vi.fn(() => 'agent0.session.lookup'),
    sessionUpdate: vi.fn(() => 'agent0.session.update'),
    // Memory topics
    memoryInvestigationComplete: vi.fn(() => 'agent0.memory.investigation-complete'),
    memoryDaemonSearch: vi.fn(() => 'agent0.memory.daemon-search'),
    // Admin topics
    adminSetFigmaToken: vi.fn(() => 'agent0.admin.set-figma-token'),
    skillsList: vi.fn(() => 'agent0.skills.list'),
    skillsValidate: vi.fn(() => 'agent0.skills.validate'),
    skillsTest: vi.fn(() => 'agent0.skills.test'),
    // Context file topics (memory-service <-> daemon)
    contextFileRead: vi.fn(() => 'agent0.daemon.context.read'),
    contextFileWrite: vi.fn(() => 'agent0.daemon.context.write'),
  },
}));

vi.mock('../daemon/scheduler', () => {
  return {
    SchedulerService: function() {
      return { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn() };
    },
  };
});

vi.mock('../daemon/poll-watcher', () => {
  return {
    PollWatcher: function() {
      return { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn() };
    },
  };
});

vi.mock('../daemon/investigation-session-manager', () => {
  return {
    InvestigationSessionManager: function() { return mocks.sessionManager; },
  };
});

vi.mock('../daemon/claude-runner', () => {
  return {
    ClaudeRunner: function() { return mocks.claudeRunner; },
    StreamChunk: {},
  };
});

vi.mock('../daemon/runners', () => {
  return {
    createRunner: vi.fn(() => mocks.claudeRunner),
    createRunnerForMode: vi.fn(() => mocks.claudeRunner),
    getProviderForModeInfo: vi.fn(() => 'claude'),
    ICLIRunner: {},
    RunnerChunk: {},
  };
});

// Capture the onSpawnChildAgent callback so we can test child agent chunk publishing
let capturedCoordinatorConfig: any;
vi.mock('../daemon/code-change-coordinator', () => ({
  initCodeChangeCoordinator: vi.fn().mockImplementation((config: any) => {
    capturedCoordinatorConfig = config;
    return mocks.coordinator;
  }),
  CodeChangeCoordinator: vi.fn(),
}));

// Store multi-repo worktree manager mock in mocks for test access
const multiRepoWorktreeManagerMock = {
  findWorktreeByCoordinatorPrefix: vi.fn(),
  findWorktreeByPath: vi.fn(),
};

vi.mock('../daemon/multi-repo-worktree-manager', () => ({
  getMultiRepoWorktreeManager: vi.fn(() => multiRepoWorktreeManagerMock),
}));

vi.mock('../linear', () => ({
  getLinearClient: vi.fn(() => ({
    getTicket: vi.fn().mockResolvedValue(null),
    createTicket: vi.fn(),
  })),
}));

vi.mock('../guard/security', () => ({
  getSecurityGuard: vi.fn(() => ({
    isAvailable: vi.fn().mockResolvedValue(true),
    warmup: vi.fn().mockResolvedValue(true),
    getWarmupError: vi.fn().mockReturnValue(null),
    validateInput: vi.fn().mockResolvedValue({ safe: true }),
    validateOutput: vi.fn().mockResolvedValue({ safe: true }),
    llmValidateOutput: vi.fn().mockResolvedValue({ safe: true }),
    redactSensitiveData: vi.fn((output: string) => output),
  })),
  SecurityGuard: vi.fn(),
}));

vi.mock('../daemon/session-lookup', () => ({
  findSession: vi.fn().mockImplementation((...args: any[]) => mocks.findSession(...args)),
  findAllSessions: vi.fn().mockImplementation((...args: any[]) => mocks.findAllSessions(...args)),
  findCodingSession: vi.fn().mockImplementation((...args: any[]) => mocks.findCodingSession(...args)),
  updateSessionMetadata: vi.fn().mockImplementation((...args: any[]) => mocks.updateSessionMetadata(...args)),
}));

// Import after mocks are set up
import { InvestigationDaemon } from '../daemon/index';
import type { InvestigationRequest, InvestigationFollowup, CodeChangeRequest } from '../nats/types';

describe('InvestigationDaemon', () => {
  let daemon: any;
  let testDir: string;
  let subscriptionHandlers: Map<string, (msg: any, subject?: string) => Promise<void>>;
  let respondToHandlers: Map<string, (msg: any) => Promise<any>>;

  beforeEach(async () => {
    vi.clearAllMocks();

    // Create temp directory
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-test-'));

    // Capture subscription handlers
    subscriptionHandlers = new Map();
    mocks.natsClient.subscribe.mockImplementation(async (topic: string, handler: any) => {
      subscriptionHandlers.set(topic, handler);
      return undefined;
    });

    // Capture respondTo handlers (for request-reply patterns like sessionLookup/sessionUpdate)
    respondToHandlers = new Map();
    mocks.natsClient.respondTo.mockImplementation(async (topic: string, handler: any) => {
      respondToHandlers.set(topic, handler);
      return undefined;
    });

    // Create daemon without starting
    daemon = new InvestigationDaemon({
      worktreeBasePath: testDir,
    });
  });

  afterEach(async () => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  describe('initialization', () => {
    it('initializes all components on start', async () => {
      // Skip env validation by setting required vars
      const originalEnv = { ...process.env };
      process.env.ANTHROPIC_API_KEY = 'test-key';
      process.env.LINEAR_API_KEY = 'test-key';
      process.env.GITHUB_TOKEN = 'test-key';
      process.env.DATADOG_API_KEY = 'test-key';
      process.env.DATADOG_APP_KEY = 'test-key';
      process.env.DEV_LIVE_DB_PASSWORD = 'test';
      process.env.PROD_LIVE_DB_PASSWORD = 'test';
      process.env.DEV_PWCC_PASSWORD = 'test';
      process.env.PROD_PWCC_PASSWORD = 'test';
      process.env.DEV_PRODUCT_SYNC_DB_PASSWORD = 'test';
      process.env.PROD_PRODUCT_SYNC_DB_PASSWORD = 'test';
      process.env.UMBRELLA_SOPS_AGE_KEY = 'test';
      process.env.LIVE_API_EJSON_KEY = 'test';
      process.env.LIVE_API_EJSON_PUBKEY = 'test';
      process.env.LIVE_WEB_EJSON_KEY = 'test';
      process.env.LIVE_WEB_EJSON_PUBKEY = 'test';
      process.env.BACK_OFFICE_GO_EJSON_KEY = 'test';
      process.env.BACK_OFFICE_GO_EJSON_PUBKEY = 'test';

      await daemon.start();

      expect(mocks.sessionManager.initialize).toHaveBeenCalled();
      expect(mocks.coordinator.initialize).toHaveBeenCalled();
      expect(mocks.natsClient.subscribe).toHaveBeenCalled();

      // Restore env
      process.env = originalEnv;
    });

    it('subscribes to required NATS topics', async () => {
      const originalEnv = { ...process.env };
      setRequiredEnvVars();

      await daemon.start();

      // Check that we subscribed to all expected topics
      const subscribedTopics = mocks.natsClient.subscribe.mock.calls.map((call: any[]) => call[0]);
      expect(subscribedTopics).toContain('agent0.investigation.request');
      expect(subscribedTopics).toContain('agent0.investigation.*.followup');
      expect(subscribedTopics).toContain('agent0.codechange.request');
      expect(subscribedTopics).toContain('agent0.codechange.*.approval');

      process.env = originalEnv;
    });
  });

  describe('handleInvestigationRequest', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('acquires worktree and starts Claude session', async () => {
      const request: InvestigationRequest = {
        id: 'inv-test-123',
        botId: 'bot-1',
        prompt: 'Investigate the issue',
        app: 'live-api',
        createdAt: new Date().toISOString(),
        ...slackFields,
      };

      const handler = subscriptionHandlers.get('agent0.investigation.request');
      expect(handler).toBeDefined();

      await handler!(request);

      expect(mocks.sessionManager.acquireForInvestigation).toHaveBeenCalledWith('inv-test-123');
      expect(mocks.claudeRunner.startSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'inv-test-123',
          worktreePath: '/repos/sessions/investigation-test',
          prompt: 'Investigate the issue',
          app: 'live-api',
          context: expect.objectContaining({ memoryContext: undefined }),
          mode: 'investigation',
        }),
        expect.any(Function)
      );
    });

    it('requests memory context from memory service via NATS before investigation', async () => {
      const request: InvestigationRequest = {
        id: 'inv-mem-123',
        botId: 'bot-1',
        prompt: 'Why is checkout slow?',
        app: 'live-api',
        createdAt: new Date().toISOString(),
        ...slackFields,
      };

      const handler = subscriptionHandlers.get('agent0.investigation.request');
      await handler!(request);

      expect(mocks.natsClient.request).toHaveBeenCalledWith(
        'agent0.memory.daemon-search',
        { query: 'Why is checkout slow?' },
        { timeout: 5000 }
      );
    });

    it('injects memory context into investigation when memory service returns results', async () => {
      mocks.natsClient.request.mockResolvedValue({
        memoryContext: '1. **Past incident** (incident, 85% relevant)\n   Channel: #inc-test',
        resultCount: 1,
        durationMs: 50,
      });

      const request: InvestigationRequest = {
        id: 'inv-with-mem',
        botId: 'bot-1',
        prompt: 'Checkout slowness',
        app: 'live-api',
        createdAt: new Date().toISOString(),
        ...slackFields,
      };

      const handler = subscriptionHandlers.get('agent0.investigation.request');
      await handler!(request);

      expect(mocks.claudeRunner.startSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'inv-with-mem',
          worktreePath: '/repos/sessions/investigation-test',
          prompt: 'Checkout slowness',
          app: 'live-api',
          context: expect.objectContaining({
            memoryContext: '1. **Past incident** (incident, 85% relevant)\n   Channel: #inc-test',
          }),
          mode: 'investigation',
        }),
        expect.any(Function)
      );
    });

    it('continues without memory context when memory service times out', async () => {
      mocks.natsClient.request.mockRejectedValue(new Error('Request to agent0.memory.daemon-search timed out after 5000ms'));

      const request: InvestigationRequest = {
        id: 'inv-timeout',
        botId: 'bot-1',
        prompt: 'Debug auth',
        app: 'live-api',
        createdAt: new Date().toISOString(),
        ...slackFields,
      };

      const handler = subscriptionHandlers.get('agent0.investigation.request');
      await handler!(request);

      expect(mocks.claudeRunner.startSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'inv-timeout',
          worktreePath: '/repos/sessions/investigation-test',
          prompt: 'Debug auth',
          app: 'live-api',
          context: expect.objectContaining({ memoryContext: undefined }),
          mode: 'investigation',
        }),
        expect.any(Function)
      );
    });

    it('publishes response chunks via NATS', async () => {
      const request: InvestigationRequest = {
        id: 'inv-chunk-test',
        botId: 'bot-1',
        prompt: 'Test prompt',
        app: 'live-api',
        createdAt: new Date().toISOString(),
        ...slackFields,
      };

      // Capture the onChunk callback
      let onChunkCallback: (chunk: any) => void;
      mocks.claudeRunner.startSession.mockImplementation(
        async (config: any, onChunk: any) => {
          onChunkCallback = onChunk;
        }
      );

      const handler = subscriptionHandlers.get('agent0.investigation.request');
      await handler!(request);

      // Simulate a text chunk
      await onChunkCallback!({
        type: 'text',
        content: 'Found the issue',
        timestamp: new Date(),
      });

      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        'agent0.investigation.inv-chunk-test.response',
        expect.objectContaining({
          id: 'inv-chunk-test',
          botId: 'bot-1',
          chunk: 'Found the issue',
          chunkType: 'text',
        })
      );
    });

    it('publishes completion and writes metadata on complete', async () => {
      // Create a real temp worktree dir for this test
      const worktreePath = fs.mkdtempSync(path.join(testDir, 'worktree-'));

      // Create the sessions directory for investigation metadata
      const sessionsDir = path.join(testDir, 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });

      // Update mock to return the real path
      mocks.sessionManager.acquireForInvestigation.mockResolvedValueOnce({
        id: 'wt-complete',
        path: worktreePath,
        branch: 'main'
      });

      const request: InvestigationRequest = {
        id: 'inv-complete-test',
        botId: 'bot-1',
        prompt: 'Test prompt',
        app: 'live-api',
        createdAt: new Date().toISOString(),
        ...slackFields,
      };

      let onChunkCallback: (chunk: any) => void;
      mocks.claudeRunner.startSession.mockImplementation(
        async (config: any, onChunk: any) => {
          onChunkCallback = onChunk;
        }
      );

      const handler = subscriptionHandlers.get('agent0.investigation.request');
      await handler!(request);

      // Simulate completion
      await onChunkCallback!({
        type: 'complete',
        content: 'Investigation done',
        timestamp: new Date(),
      });

      // Should publish complete message
      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        'agent0.investigation.inv-complete-test.complete',
        expect.objectContaining({
          id: 'inv-complete-test',
          success: true,
        })
      );

      // Investigations write metadata to sessions/investigation-{shortId}/.agent0.json
      // shortId is first 8 chars of session ID
      const shortId = 'inv-complete-test'.substring(0, 8);  // 'inv-comp'
      const metadataPath = path.join(sessionsDir, `investigation-${shortId}`, '.agent0.json');
      expect(fs.existsSync(metadataPath)).toBe(true);
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'));
      expect(metadata.type).toBe('investigation');
      expect(metadata.sessionId).toBe('inv-complete-test');
    });

    it('handles errors gracefully', async () => {
      mocks.sessionManager.acquireForInvestigation.mockRejectedValueOnce(new Error('No worktrees available'));

      const request: InvestigationRequest = {
        id: 'inv-error-test',
        botId: 'bot-1',
        prompt: 'Test prompt',
        app: 'live-api',
        createdAt: new Date().toISOString(),
        ...slackFields,
      };

      const handler = subscriptionHandlers.get('agent0.investigation.request');
      await handler!(request);

      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        'agent0.investigation.inv-error-test.complete',
        expect.objectContaining({
          id: 'inv-error-test',
          success: false,
          error: 'No worktrees available',
        })
      );
    });
  });

  describe('handleFollowup', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('resumes existing session with follow-up', async () => {
      mocks.findSession.mockResolvedValueOnce({
        worktreePath: '/repos/sessions/investigation-inv-exis',  // metadata dir path
        metadata: { type: 'investigation', sessionId: 'inv-existing' },
      });

      const followup: InvestigationFollowup = {
        id: 'inv-existing',
        botId: 'bot-1',
        prompt: 'What about this?',
        timestamp: new Date().toISOString(),
        slackUserId: slackFields.slackUserId,
        slackThreadTs: slackFields.slackThreadTs,
      };

      const handler = subscriptionHandlers.get('agent0.investigation.*.followup');
      await handler!(followup);

      // Investigations resume from /repos (mainRepoPath), NOT the metadata directory
      // The Claude session was originally created there
      expect(mocks.claudeRunner.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'inv-existing',
          prompt: expect.stringContaining('What about this?'),
          worktreePathOverride: '/repos',  // Investigations use mainRepoPath, not metadata dir
        }),
        expect.any(Function)
      );
    });

    it('handles plan creation follow-ups', async () => {
      mocks.findSession.mockResolvedValueOnce({
        worktreePath: '/repos/sessions/investigation-inv-plan',  // metadata dir path
        metadata: { type: 'investigation', sessionId: 'inv-plan' },
      });

      const followup: InvestigationFollowup = {
        id: 'inv-plan',
        botId: 'bot-1',
        prompt: 'Create implementation plan',
        metadata: { type: 'plan_creation' },
        slackChannel: 'C123',
        slackThreadTs: '123.456',
        slackUserId: 'U123',
        slackUserName: 'user',
        timestamp: new Date().toISOString(),
      };

      const handler = subscriptionHandlers.get('agent0.investigation.*.followup');
      await handler!(followup);

      // Should create plans worktree
      expect(mocks.sessionManager.createPlansWorktree).toHaveBeenCalledWith('inv-plan');

      // Should pass plans worktree to follow-up
      // Investigations resume from /repos (mainRepoPath), NOT the metadata directory
      expect(mocks.claudeRunner.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'inv-plan',
          prompt: expect.stringContaining('/repos/sessions/plans-abc12345'),
          worktreePathOverride: '/repos',  // Investigations use mainRepoPath, not metadata dir
          additionalDirs: ['/repos/sessions/plans-abc12345'],
          allowEdit: true,  // allowEdit for plan creation
        }),
        expect.any(Function)
      );
    });
  });

  describe('handleCodeChangeRequest', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('delegates to coordinator', async () => {
      const request: CodeChangeRequest = {
        id: 'cc-test-123',
        botId: 'bot-1',
        slackUserId: 'U123',
        slackUserName: 'user',
        slackChannel: 'C123',
        slackThreadTs: '123.456',
        prompt: 'Implement this feature',
        repos: ['live-api'],
        createdAt: new Date().toISOString(),
      };

      const handler = subscriptionHandlers.get('agent0.codechange.request');
      await handler!(request);

      expect(mocks.coordinator.handleCodeChangeRequest).toHaveBeenCalledWith(request);
    });
  });

  describe('handleCodeChangeApproval', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('handles approvals with new sessionId field', async () => {
      const approval = {
        sessionId: 'session-123',
        approved: true,
        comment: 'LGTM',
      };

      const handler = subscriptionHandlers.get('agent0.codechange.*.approval');
      await handler!(approval);

      expect(mocks.coordinator.handleApproval).toHaveBeenCalledWith(
        'session-123',
        true,
        'LGTM'
      );
    });

    it('handles approvals with legacy coordinatorId field', async () => {
      const approval = {
        coordinatorId: 'legacy-123',
        approved: false,
        comment: 'Needs changes',
      };

      const handler = subscriptionHandlers.get('agent0.codechange.*.approval');
      await handler!(approval);

      expect(mocks.coordinator.handleApproval).toHaveBeenCalledWith(
        'legacy-123',
        false,
        'Needs changes'
      );
    });
  });

  describe('extractTicketAndPlan', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('extracts ticket identifier from response', () => {
      // Access private method via daemon instance
      const result = (daemon as any).extractTicketAndPlan(
        'Created Linear ticket: IRB-123 for this issue'
      );

      expect(result.ticketIdentifiers).toContain('IRB-123');
    });

    it('extracts Linear URL', () => {
      const result = (daemon as any).extractTicketAndPlan(
        'Created IRB-456 (https://linear.app/fanatics-live/issue/IRB-456)'
      );

      expect(result.ticketIdentifiers).toContain('IRB-456');
      expect(result.ticketUrl).toBe('https://linear.app/fanatics-live/issue/IRB-456');
    });

    it('extracts plan PR URL', () => {
      const result = (daemon as any).extractTicketAndPlan(
        'Created plan PR: https://github.com/fanatics-live/plans/pull/99'
      );

      expect(result.planPrUrl).toBe('https://github.com/fanatics-live/plans/pull/99');
    });

    it('extracts plans worktree path', () => {
      const result = (daemon as any).extractTicketAndPlan(
        'Plans worktree: /repos/sessions/plans-abc12345'
      );

      expect(result.plansWorktreePath).toBe('/repos/sessions/plans-abc12345');
    });

    it('extracts mentioned repos', () => {
      const result = (daemon as any).extractTicketAndPlan(
        'This affects live-api and live-web repositories'
      );

      expect(result.repos).toContain('live-api');
      expect(result.repos).toContain('live-web');
    });

    it('handles all team prefixes', () => {
      const prefixes = ['IRB', 'IRW', 'LBB', 'LBW', 'BEC', 'MKT', 'IOSC', 'PLA'];

      for (const prefix of prefixes) {
        const result = (daemon as any).extractTicketAndPlan(
          `Ticket: ${prefix}-999`
        );
        expect(result.ticketIdentifiers).toContain(`${prefix}-999`);
      }
    });

    it('extracts multiple ticket identifiers', () => {
      const result = (daemon as any).extractTicketAndPlan(
        'Created tickets: IOSC-100, IOSC-200, IRB-300'
      );
      expect(result.ticketIdentifiers).toHaveLength(3);
      expect(result.ticketIdentifiers).toContain('IOSC-100');
      expect(result.ticketIdentifiers).toContain('IOSC-200');
      expect(result.ticketIdentifiers).toContain('IRB-300');
    });
  });

  describe('extractPrUrl', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('extracts PR URL with PR: prefix', () => {
      const result = (daemon as any).extractPrUrl(
        'Created the fix.\nPR: https://github.com/org/repo/pull/123'
      );

      expect(result).toBe('https://github.com/org/repo/pull/123');
    });

    it('extracts PR URL with Pull Request: prefix', () => {
      const result = (daemon as any).extractPrUrl(
        'Pull Request: https://github.com/org/repo/pull/456'
      );

      expect(result).toBe('https://github.com/org/repo/pull/456');
    });

    it('extracts standalone GitHub PR URL', () => {
      const result = (daemon as any).extractPrUrl(
        'Check it out at https://github.com/org/repo/pull/789 for details'
      );

      expect(result).toBe('https://github.com/org/repo/pull/789');
    });

    it('cleans trailing punctuation', () => {
      const result = (daemon as any).extractPrUrl(
        'PR: https://github.com/org/repo/pull/123)'
      );

      expect(result).toBe('https://github.com/org/repo/pull/123');
    });

    it('returns undefined when no PR URL found', () => {
      const result = (daemon as any).extractPrUrl(
        'No PR was created'
      );

      expect(result).toBeUndefined();
    });

    it('extracts PR URL from accumulated multi-line content', () => {
      // Simulates accumulated content from multiple chunks (like Codex does)
      const accumulatedContent = `
_Analyzing the codebase..._
Reading file src/index.ts
Making changes to fix the bug
✓ \`git add .\`
✓ \`git commit -m "Fix auth bug"\`
✓ \`gh pr create --title "Fix auth bug" --body "..."\`
https://github.com/fanatics-live/live-api/pull/999
Done!
      `.trim();

      const result = (daemon as any).extractPrUrl(accumulatedContent);
      expect(result).toBe('https://github.com/fanatics-live/live-api/pull/999');
    });

    it('extracts PR URL even when it appears early in accumulated content', () => {
      // PR URL might appear in the middle of output
      const accumulatedContent = `
Created PR: https://github.com/org/repo/pull/123
Now running tests...
Tests passed!
All done.
      `.trim();

      const result = (daemon as any).extractPrUrl(accumulatedContent);
      expect(result).toBe('https://github.com/org/repo/pull/123');
    });
  });

  describe('PR URL extraction from child agent completion', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('extracts PR URL from accumulated content when complete chunk is empty', async () => {
      // This tests the bug fix: Codex sends empty content in turn.completed,
      // so we need to extract PR from accumulated text chunks

      // Simulate accumulated content from multiple chunks
      const accumulatedContent = 'Made changes\nhttps://github.com/org/repo/pull/555\nDone';
      const emptyCompleteContent = '';

      // The extractPrUrl should find it in accumulated content
      // In the daemon, we do: extractPrUrl(accumulated) || extractPrUrl(complete)
      const prUrl = (daemon as any).extractPrUrl(accumulatedContent) ||
                   (daemon as any).extractPrUrl(emptyCompleteContent);

      expect(prUrl).toBe('https://github.com/org/repo/pull/555');
    });

    it('falls back to complete content when accumulated has no PR', async () => {
      const accumulatedContent = 'Made changes to the file';
      const completeContent = 'Done! PR: https://github.com/org/repo/pull/666';

      const prUrl = (daemon as any).extractPrUrl(accumulatedContent) ||
                   (daemon as any).extractPrUrl(completeContent);

      expect(prUrl).toBe('https://github.com/org/repo/pull/666');
    });

    it('prefers accumulated content PR over complete chunk PR', async () => {
      // In the daemon, we do: extractPrUrl(accumulated) || extractPrUrl(complete)
      // So accumulated takes precedence
      const accumulatedContent = 'PR: https://github.com/org/repo/pull/111';
      const completeContent = 'PR: https://github.com/org/repo/pull/222';

      const prUrl = (daemon as any).extractPrUrl(accumulatedContent) ||
                   (daemon as any).extractPrUrl(completeContent);

      // Accumulated takes precedence
      expect(prUrl).toBe('https://github.com/org/repo/pull/111');
    });

    it('returns undefined when neither has PR URL', async () => {
      const accumulatedContent = 'Made some changes';
      const completeContent = 'Done!';

      const prUrl = (daemon as any).extractPrUrl(accumulatedContent) ||
                   (daemon as any).extractPrUrl(completeContent);

      expect(prUrl).toBeUndefined();
    });
  });

  describe('session recovery', () => {
    it('restores sessions from worktree metadata on startup', async () => {
      mocks.findAllSessions.mockResolvedValueOnce([
        {
          worktreePath: '/repos/sessions/inv-1',
          metadata: {
            type: 'investigation',
            sessionId: 'session-1',
            shortId: 'inv-1',
            botId: 'bot-1',
          },
        },
        {
          worktreePath: '/repos/sessions/inv-2',
          metadata: {
            type: 'investigation',
            sessionId: 'session-2',
            shortId: 'inv-2',
            botId: 'bot-2',
          },
        },
      ]);

      setRequiredEnvVars();
      await daemon.start();

      expect(mocks.findAllSessions).toHaveBeenCalledWith('investigation');

      // The daemon should have restored the sessions to activeInvestigations
      const activeInvestigations = (daemon as any).activeInvestigations;
      expect(activeInvestigations.get('session-1')).toEqual({
        worktreeId: 'inv-1',
        botId: 'bot-1',
      });
      expect(activeInvestigations.get('session-2')).toEqual({
        worktreeId: 'inv-2',
        botId: 'bot-2',
      });
    });
  });

  describe('status publishing', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('publishes status to NATS', async () => {
      // Both investigationRunner and codingRunner use the same mock, so total = 2 + 2 = 4
      mocks.claudeRunner.getActiveCount.mockReturnValue(2);
      mocks.sessionManager.getStatus.mockReturnValue({ available: 3, total: 5 });

      // Call private method
      await (daemon as any).publishStatus();

      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        'agent0.investigation.status',
        expect.objectContaining({
          activeInvestigations: 4,  // 2 from investigationRunner + 2 from codingRunner
          availableWorktrees: 3,
          totalWorktrees: 5,
        })
      );
    });
  });

  describe('shutdown', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('shuts down all components', async () => {
      // Mock process.exit to prevent test from exiting
      const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);

      await (daemon as any).shutdown();

      expect(mocks.claudeRunner.shutdown).toHaveBeenCalled();
      expect(mocks.sessionManager.shutdown).toHaveBeenCalled();
      expect(mocks.coordinator.shutdown).toHaveBeenCalled();
      expect(mocks.natsClient.disconnect).toHaveBeenCalled();

      mockExit.mockRestore();
    });
  });

  describe('child agent follow-ups', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('handles user messages in coding threads', async () => {
      // Set up coordinator to return session
      mocks.coordinator.getSession.mockReturnValue({
        id: 'session-123',
        botId: 'bot-1',
        investigationId: 'inv-123',
        childAgents: [
          {
            repo: 'live-api',
            agentId: 'agent-456',
            worktreePath: '/repos/sessions/live-api-123',
            branchName: 'feature/fix',
            threadTs: '123.456',
            status: 'running',
          },
        ],
      });

      const message = {
        type: 'user_message',
        sessionId: 'session-123',
        repo: 'live-api',
        text: 'Also fix this bug',
        userId: 'U123',
        timestamp: '1234567890',
      };

      const handler = subscriptionHandlers.get('agent0.codechange.*.*');
      await handler!(message, 'agent0.codechange.session-123.live-api');

      expect(mocks.claudeRunner.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'agent-456',
          prompt: 'Also fix this bug',
          worktreePathOverride: '/repos/sessions/live-api-123',
        }),
        expect.any(Function)
      );
    });

    it('deduplicates follow-up messages', async () => {
      mocks.coordinator.getSession.mockReturnValue({
        id: 'session-123',
        botId: 'bot-1',
        childAgents: [
          {
            repo: 'live-api',
            agentId: 'agent-456',
            worktreePath: '/repos/sessions/live-api-123',
            status: 'running',
          },
        ],
      });

      const message = {
        type: 'user_message',
        sessionId: 'session-123',
        repo: 'live-api',
        text: 'Fix this',
        userId: 'U123',
        timestamp: '1234567890',  // Same timestamp = duplicate
      };

      const handler = subscriptionHandlers.get('agent0.codechange.*.*');

      // First call
      await handler!(message, 'agent0.codechange.session-123.live-api');
      expect(mocks.claudeRunner.resumeSession).toHaveBeenCalledTimes(1);

      // Duplicate call with same timestamp
      await handler!(message, 'agent0.codechange.session-123.live-api');
      expect(mocks.claudeRunner.resumeSession).toHaveBeenCalledTimes(1);  // Not called again
    });

    it('recovers child agent via worktree manager when coordinator state is missing', async () => {
      // This test catches the bug where worktreePath wasn't correctly passed
      // during recovery after daemon restart

      // Coordinator has no state (simulating daemon restart)
      mocks.coordinator.getSession.mockReturnValue(null);
      mocks.coordinator.findSessionByPrefix.mockReturnValue(null);

      // Session lookup also returns null
      mocks.findSession.mockResolvedValueOnce(null);

      // But worktree manager finds the worktree
      const recoveredWorktreePath = '/repos/sessions/live-api-coding-90512484';
      multiRepoWorktreeManagerMock.findWorktreeByCoordinatorPrefix.mockReturnValue({
        path: recoveredWorktreePath,
        sessionId: 'coding-90512484',
        providerSessionId: '06fcb402-9601-487d-9059-ee819a5078a3',  // The Claude session ID
        provider: 'claude',
        branch: 'agent0/fix-bug',
      });

      const message = {
        type: 'user_message',
        sessionId: 'coord-123',  // Coordinator session ID
        repo: 'live-api',
        text: 'Continue the work',
        userId: 'U123',
        timestamp: '9999999999',  // Unique timestamp
      };

      const handler = subscriptionHandlers.get('agent0.codechange.*.*');
      await handler!(message, 'agent0.codechange.coord-123.live-api');

      // Verify resumeSession was called with the RECOVERED worktreePath
      expect(mocks.claudeRunner.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: '06fcb402-9601-487d-9059-ee819a5078a3',  // Provider session ID, not coordinator ID
          prompt: 'Continue the work',
          worktreePathOverride: recoveredWorktreePath,  // This is the key assertion - correct worktreePath
        }),
        expect.any(Function)
      );
    });

    it('passes coding session worktreePath containing -coding- suffix', async () => {
      // This test ensures the worktreePath contains -coding- so that
      // buildResumeCommand correctly detects it as a coding session
      mocks.coordinator.getSession.mockReturnValue({
        id: 'session-coding-test',
        botId: 'bot-1',
        childAgents: [
          {
            repo: 'live-api',
            agentId: 'agent-coding',
            // Path MUST contain -coding- for resume command to detect it
            worktreePath: '/repos/sessions/live-api-coding-abc12345',
            branchName: 'feature/fix',
            threadTs: '123.456',
            status: 'running',
          },
        ],
      });

      const message = {
        type: 'user_message',
        sessionId: 'session-coding-test',
        repo: 'live-api',
        text: 'Run tests',
        userId: 'U123',
        timestamp: '8888888888',
      };

      const handler = subscriptionHandlers.get('agent0.codechange.*.*');
      await handler!(message, 'agent0.codechange.session-coding-test.live-api');

      expect(mocks.claudeRunner.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'agent-coding',
          prompt: 'Run tests',
          worktreePathOverride: '/repos/sessions/live-api-coding-abc12345',  // Contains -coding-
        }),
        expect.any(Function)
      );
    });
  });

  describe('unified follow-up handler', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('handles investigation follow-ups', async () => {
      mocks.findSession.mockResolvedValueOnce({
        worktreePath: '/repos/sessions/investigation-abc12345',
        metadata: { type: 'investigation', sessionId: 'abc12345' },
      });

      const message = {
        sessionId: 'abc12345',
        text: 'What else?',
        userId: 'U123',
      };

      const handler = subscriptionHandlers.get('agent0.session.*.followup');
      await handler!(message);

      expect(mocks.claudeRunner.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'abc12345',
          prompt: expect.stringContaining('What else?'),
          worktreePathOverride: '/repos/sessions/investigation-abc12345',
        }),
        expect.any(Function)
      );
    });

    it('returns early if session not found', async () => {
      mocks.findSession.mockResolvedValueOnce(null);

      const message = {
        sessionId: 'nonexistent',
        text: 'Hello?',
        userId: 'U123',
      };

      const handler = subscriptionHandlers.get('agent0.session.*.followup');
      await handler!(message);

      expect(mocks.claudeRunner.resumeSession).not.toHaveBeenCalled();
    });

    it('reads providerSessionId from coding session metadata and resumes correct CLI session', async () => {
      const providerSessionId = '06fcb402-9601-487d-9059-ee819a5078a3';
      mocks.findSession.mockResolvedValueOnce({
        worktreePath: '/repos/sessions/live-api-coding-abc12345',
        metadata: {
          type: 'coding',
          sessionId: 'coding-abc12345',
          shortId: 'abc12345',
          parentSessionId: 'coord-parent01',
          provider: 'claude',
          providerSessionId,
          repo: 'live-api',
          branch: 'agent0/fix-bug',
          status: 'running',
          botId: 'bot1',
          slackChannel: 'C-CODING',
          slackThreadTs: '1234567890.100',
          originalChannel: 'C-ENG',
          originalThreadTs: '1234567890.000',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        },
      });

      const message = {
        sessionId: 'coding-abc12345',
        text: 'fix the tests',
        userId: 'U123',
        repo: 'live-api',
      };

      const handler = subscriptionHandlers.get('agent0.session.*.followup');
      await handler!(message);

      // Should resume with providerSessionId (the CLI UUID), not the coding session ID
      expect(mocks.claudeRunner.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: providerSessionId,
          prompt: 'fix the tests',
          worktreePathOverride: '/repos/sessions/live-api-coding-abc12345',
        }),
        expect.any(Function)
      );
    });

    it('uses correct runner based on provider in metadata', async () => {
      const { createRunner: createRunnerMock } = await import('../daemon/runners');
      const codexRunner = {
        ...mocks.claudeRunner,
        provider: 'codex',
        resumeSession: vi.fn().mockResolvedValue(undefined),
        on: vi.fn().mockReturnThis(),
      };
      (createRunnerMock as any).mockReturnValueOnce(codexRunner);

      mocks.findSession.mockResolvedValueOnce({
        worktreePath: '/repos/sessions/live-api-coding-codex123',
        metadata: {
          type: 'coding',
          sessionId: 'coding-codex123',
          shortId: 'codex123',
          parentSessionId: 'coord-parent01',
          provider: 'codex',
          providerSessionId: 'codex-cli-uuid',
          repo: 'live-api',
          branch: 'agent0/fix-bug-codex',
          status: 'running',
          botId: 'bot1',
          slackChannel: 'C-CODING',
          slackThreadTs: '1234567890.200',
          originalChannel: 'C-ENG',
          originalThreadTs: '1234567890.000',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        },
      });

      const message = {
        sessionId: 'coding-codex123',
        text: 'continue',
        userId: 'U123',
        repo: 'live-api',
      };

      const handler = subscriptionHandlers.get('agent0.session.*.followup');
      await handler!(message);

      expect(createRunnerMock).toHaveBeenCalledWith('codex', expect.any(Object));
      expect(codexRunner.resumeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'codex-cli-uuid',
          prompt: 'continue',
          worktreePathOverride: '/repos/sessions/live-api-coding-codex123',
        }),
        expect.any(Function)
      );
    });

    it('publishes coding follow-up response chunks to codeChangeChildAgentResponse topic', async () => {
      const providerSessionId = 'cli-uuid-123';
      mocks.findSession.mockResolvedValueOnce({
        worktreePath: '/repos/sessions/live-api-coding-chunk01',
        metadata: {
          type: 'coding',
          sessionId: 'coding-chunk01',
          shortId: 'chunk01',
          parentSessionId: 'coord-parent01',
          provider: 'claude',
          providerSessionId,
          repo: 'live-api',
          branch: 'agent0/fix',
          status: 'running',
          botId: 'bot1',
          slackChannel: 'C-CODING',
          slackThreadTs: '1234567890.300',
          originalChannel: 'C-ENG',
          originalThreadTs: '1234567890.000',
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
        },
      });

      // Simulate resumeSession calling the chunk callback
      mocks.claudeRunner.resumeSession.mockImplementation(
        async (_params: any, onChunk: any) => {
          await onChunk({ type: 'text', content: 'Working on it...', timestamp: new Date() });
          await onChunk({ type: 'complete', content: '', timestamp: new Date() });
        }
      );

      const message = {
        sessionId: 'coding-chunk01',
        text: 'fix tests',
        userId: 'U123',
        repo: 'live-api',
      };

      const handler = subscriptionHandlers.get('agent0.session.*.followup');
      await handler!(message);

      // Should publish to codeChangeChildAgentResponse topic (not sessionResponse)
      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        'agent0.codechange.coord-parent01.live-api.response',
        expect.objectContaining({
          sessionId: 'coding-chunk01',
          coordinatorId: 'coord-parent01',
          provider: 'claude',
          repo: 'live-api',
          chunk: 'Working on it...',
          chunkType: 'text',
          isComplete: false,
        })
      );

      // Also should publish completion chunk
      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        'agent0.codechange.coord-parent01.live-api.response',
        expect.objectContaining({
          isComplete: true,
          chunkType: 'complete',
        })
      );
    });

    it('publishes investigation follow-up response chunks to sessionResponse topic', async () => {
      mocks.findSession.mockResolvedValueOnce({
        worktreePath: '/repos/sessions/investigation-inv12345',
        metadata: { type: 'investigation', sessionId: 'inv12345' },
      });

      mocks.claudeRunner.resumeSession.mockImplementation(
        async (_params: any, onChunk: any) => {
          await onChunk({ type: 'text', content: 'Here is what I found...', timestamp: new Date() });
        }
      );

      const message = {
        sessionId: 'inv12345',
        text: 'what about errors?',
        userId: 'U123',
      };

      const handler = subscriptionHandlers.get('agent0.session.*.followup');
      await handler!(message);

      // Investigation chunks go to sessionResponse topic
      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        'agent0.session.inv12345.response',
        expect.objectContaining({
          sessionId: 'inv12345',
          chunk: 'Here is what I found...',
          chunkType: 'text',
        })
      );
    });
  });

  describe('session update handler', () => {
    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
    });

    it('updates session by sessionId', async () => {
      mocks.findSession.mockResolvedValueOnce({
        worktreePath: '/repos/sessions/live-api-inv-abc12345',
        metadata: { type: 'investigation', sessionId: 'abc12345' },
      });

      const handler = respondToHandlers.get('agent0.session.update');
      const result = await handler!({
        sessionId: 'abc12345',
        updates: { planningState: 'code_change' },
      });

      expect(result.success).toBe(true);
      expect(mocks.findSession).toHaveBeenCalledWith('abc12345');
      expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(
        '/repos/sessions/live-api-inv-abc12345',
        { planningState: 'code_change' }
      );
    });

    it('updates coding session by parentSessionId + repo', async () => {
      mocks.findCodingSession.mockResolvedValueOnce({
        worktreePath: '/repos/sessions/live-api-coding-fec29256',
        metadata: { type: 'coding', sessionId: 'coding-fec29256', parentSessionId: 'coord-fec29256', repo: 'live-api' },
      });

      const handler = respondToHandlers.get('agent0.session.update');
      const result = await handler!({
        parentSessionId: 'coord-fec29256',
        repo: 'live-api',
        updates: { slackThreadTs: '1234567890.123456' },
      });

      expect(result.success).toBe(true);
      expect(mocks.findCodingSession).toHaveBeenCalledWith('coord-fec29256', 'live-api', undefined);
      expect(mocks.updateSessionMetadata).toHaveBeenCalledWith(
        '/repos/sessions/live-api-coding-fec29256',
        { slackThreadTs: '1234567890.123456' }
      );
    });

    it('returns error when session not found by sessionId', async () => {
      mocks.findSession.mockResolvedValueOnce(null);

      const handler = respondToHandlers.get('agent0.session.update');
      const result = await handler!({
        sessionId: 'nonexistent',
        updates: { planningState: 'code_change' },
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('nonexistent');
    });

    it('returns error when coding session not found by parentSessionId + repo', async () => {
      mocks.findCodingSession.mockResolvedValueOnce(null);

      const handler = respondToHandlers.get('agent0.session.update');
      const result = await handler!({
        parentSessionId: 'coord-fec29256',
        repo: 'nonexistent-repo',
        updates: { slackThreadTs: '1234567890.123456' },
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('coord-fec29256/nonexistent-repo');
    });
  });

  /**
   * Bug regression: Child agent chunk publishing must include sessionId and provider
   *
   * Without these fields, the Slack bot can't route Claude and Codex chunks to
   * separate threads. spawnChildAgent() publishes three chunk types (text, complete,
   * error) — all must include sessionId and provider.
   */
  describe('child agent chunk publishing', () => {
    const mockSession = {
      id: 'coord-test123',
      botId: 'bot-1',
      status: 'executing' as const,
      slackUserId: 'U123',
      slackUserName: 'testuser',
      prompt: 'Fix the auth bug',
      childAgents: [],
      investigationId: 'inv-test456',
      createdAt: new Date().toISOString(),
      ticket: {
        identifier: 'IRB-999',
        title: 'Fix auth bug',
        url: 'https://linear.app/test/IRB-999',
      },
    };

    beforeEach(async () => {
      setRequiredEnvVars();
      await daemon.start();
      mocks.natsClient.publish.mockClear();
    });

    it('text chunks include sessionId and provider', async () => {
      // Mock runner to invoke onChunk synchronously with a text chunk
      mocks.claudeRunner.startSession.mockImplementation(
        async (_config: any, onChunk: any) => {
          await onChunk({ type: 'text', content: 'Implementing fix...', timestamp: new Date() });
        }
      );

      await capturedCoordinatorConfig.onSpawnChildAgent(
        mockSession, 'live-api', '/tmp/test-worktree', '1234.5678', 'claude', 'coding-abc12345'
      );
      // Allow fire-and-forget async to settle
      await new Promise((r) => setTimeout(r, 50));

      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        expect.stringContaining('codechange'),
        expect.objectContaining({
          sessionId: 'coding-abc12345',
          provider: 'claude',
          coordinatorId: 'coord-test123',
          investigationId: 'inv-test456',
          repo: 'live-api',
          chunkType: 'text',
          isComplete: false,
        })
      );
    });

    it('completion chunks include sessionId and provider', async () => {
      mocks.claudeRunner.startSession.mockImplementation(
        async (_config: any, onChunk: any) => {
          await onChunk({ type: 'complete', content: '', timestamp: new Date() });
        }
      );

      await capturedCoordinatorConfig.onSpawnChildAgent(
        mockSession, 'live-api', '/tmp/test-worktree', '1234.5678', 'claude', 'coding-abc12345'
      );
      await new Promise((r) => setTimeout(r, 50));

      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        expect.stringContaining('codechange'),
        expect.objectContaining({
          sessionId: 'coding-abc12345',
          provider: 'claude',
          coordinatorId: 'coord-test123',
          isComplete: true,
        })
      );
    });

    it('error chunks include sessionId and provider', async () => {
      mocks.claudeRunner.startSession.mockImplementation(
        async (_config: any, onChunk: any) => {
          await onChunk({ type: 'error', content: 'CLI crashed', timestamp: new Date() });
        }
      );

      await capturedCoordinatorConfig.onSpawnChildAgent(
        mockSession, 'live-api', '/tmp/test-worktree', '1234.5678', 'codex', 'coding-def67890'
      );
      await new Promise((r) => setTimeout(r, 50));

      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        expect.stringContaining('codechange'),
        expect.objectContaining({
          sessionId: 'coding-def67890',
          provider: 'codex',
          coordinatorId: 'coord-test123',
          chunkType: 'error',
          isComplete: true,
        })
      );
    });

    it('uses runner.provider as fallback when no explicit provider', async () => {
      mocks.claudeRunner.startSession.mockImplementation(
        async (_config: any, onChunk: any) => {
          await onChunk({ type: 'text', content: 'Working...', timestamp: new Date() });
        }
      );

      // Call without provider (5th arg undefined) — should fall back to runner.provider ('claude')
      await capturedCoordinatorConfig.onSpawnChildAgent(
        mockSession, 'live-api', '/tmp/test-worktree', '1234.5678', undefined, 'coding-xyz99999'
      );
      await new Promise((r) => setTimeout(r, 50));

      expect(mocks.natsClient.publish).toHaveBeenCalledWith(
        expect.stringContaining('codechange'),
        expect.objectContaining({
          sessionId: 'coding-xyz99999',
          provider: 'claude',  // Falls back to mocks.claudeRunner.provider
        })
      );
    });
  });
});

// Helper to set required env vars for tests
function setRequiredEnvVars() {
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.LINEAR_API_KEY = 'test-key';
  process.env.GITHUB_TOKEN = 'test-key';
  process.env.DATADOG_API_KEY = 'test-key';
  process.env.DATADOG_APP_KEY = 'test-key';
  process.env.DEV_LIVE_DB_PASSWORD = 'test';
  process.env.PROD_LIVE_DB_PASSWORD = 'test';
  process.env.DEV_PWCC_PASSWORD = 'test';
  process.env.PROD_PWCC_PASSWORD = 'test';
  process.env.DEV_PRODUCT_SYNC_DB_PASSWORD = 'test';
  process.env.PROD_PRODUCT_SYNC_DB_PASSWORD = 'test';
  process.env.UMBRELLA_SOPS_AGE_KEY = 'test';
  process.env.LIVE_API_EJSON_KEY = 'test';
  process.env.LIVE_API_EJSON_PUBKEY = 'test';
  process.env.LIVE_WEB_EJSON_KEY = 'test';
  process.env.LIVE_WEB_EJSON_PUBKEY = 'test';
  process.env.BACK_OFFICE_GO_EJSON_KEY = 'test';
  process.env.BACK_OFFICE_GO_EJSON_PUBKEY = 'test';
}
