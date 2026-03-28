/**
 * Agent0 Investigation Daemon
 *
 * Main entry point for the remote investigation server.
 * Listens for NATS messages and manages Claude sessions.
 */

import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { initSecrets, decodeFigmaTokenPayload, writeFigmaTokenToCredentials, storeFigmaTokenInAWS, generateMcpRuntimeConfig } from '../utils';
import { createTokenManagerFromEnv } from '../lib/github-app-token';
import { NATSClient, createNATSClient, Topics } from '../nats';
import {
  InvestigationRequest,
  InvestigationResponseChunk,
  InvestigationComplete,
  InvestigationFollowup,
  InvestigationStatus,
  InvestigationContext,
  BotnetRequest,
  BotnetResponse,
  BotnetStatusSummary,
  CodeChangeRequest,
  CodeChangeApproval,
  CoordinatorStatusUpdate,
  CoordinatorSession,
  AppContext,
  ChildAgentResponseChunk,
  ReplayRequest,
  ReplayResponse,
  ChildAgentInfo,
} from '../nats/types';
import { initCodeChangeCoordinator, CodeChangeCoordinator } from './code-change-coordinator';
import { SchedulerService } from './scheduler';
import { PollWatcher } from './poll-watcher';
import { getMultiRepoWorktreeManager } from './multi-repo-worktree-manager';
import { getLinearClient, type LinearTicket } from '../linear';
import { v4 as uuidv4 } from 'uuid';
import { InvestigationSessionManager } from './investigation-session-manager';
import { createRunnerForMode, getProviderForModeInfo, ICLIRunner, RunnerChunk, createRunner, getMultiModelConfig, CLIProvider } from './runners';
import { StreamChunk } from './claude-runner'; // Legacy type alias
import { buildFollowupPreamble } from './runners/claude/runner';
import { validateClaudeAuth } from './auth';
import { extractPrUrl as extractPrUrlUtil } from '../utils/pr-extractor';
import {
  findSession,
  findSessionByThread,
  findAllSessions,
  findCodingSession,
  updateSessionMetadata,
  type SessionLookupResult,
} from './session-lookup';
import {
  handleSessionLookup,
  handleSessionUpdate,
} from './session-handlers';
import { SecurityGuard, getSecurityGuard } from '../guard/security';
import type {
  InvestigationMetadata,
  CodingSessionMetadata,
  SessionLookupRequest,
  SessionLookupResponse,
  SessionUpdateRequest,
  SessionUpdateResponse,
  DaemonReadyMessage,
  MemoryInvestigationComplete,
  MemoryDaemonSearchRequest,
  MemoryDaemonSearchResponse,
  ContextFileReadRequest,
  ContextFileReadResponse,
  ContextFileWriteRequest,
  ContextFileWriteResponse,
  MemorySyncDirectivesRequest,
  MemorySyncDirectivesResponse,
} from '../nats/types';

interface DaemonConfig {
  natsUrl?: string;
  natsCredentials?: string;
  mainRepoPath?: string;
  worktreeBasePath?: string;
  maxWorktrees?: number;
  claudeModel?: string;
  mcpConfigPath?: string;
  // Code change coordinator config
  codingChannelId?: string;
  linearMockMode?: boolean;  // Skip actual Linear API calls (for testing)
}

class InvestigationDaemon {
  private nats: NATSClient | null = null;
  private sessionManager: InvestigationSessionManager;
  private investigationRunner: ICLIRunner;
  private codingRunner: ICLIRunner;
  private coordinator: CodeChangeCoordinator | null = null;
  private securityGuard: SecurityGuard;
  private config: DaemonConfig;
  private startTime: Date = new Date();
  private activeInvestigations: Map<string, { worktreeId: string; botId: string }> = new Map();
  // Maps replay session IDs to replay request IDs for completion callbacks
  private replaySessionMap: Map<string, string> = new Map();
  // Deduplication for follow-up messages (prevents duplicate processing from NATS redelivery)
  private recentlyProcessedFollowups: Set<string> = new Set();
  private readonly FOLLOWUP_DEDUP_TTL_MS = 60000; // Keep follow-up IDs for 60 seconds
  // Heartbeat interval for Slack bot health tracking
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private readonly HEARTBEAT_INTERVAL_MS = 30000; // Send heartbeat every 30 seconds
  private scheduler: SchedulerService | null = null;
  private pollWatcher: PollWatcher | null = null;

  constructor(config: DaemonConfig = {}) {
    this.config = config;

    this.sessionManager = new InvestigationSessionManager({
      mainRepoPath: config.mainRepoPath,
      worktreeBasePath: config.worktreeBasePath,
      maxWorktrees: config.maxWorktrees,
    });

    // Create mode-specific runners (respects CLI_PROVIDER_INVESTIGATION and CLI_PROVIDER_CODING env vars)
    const runnerConfig = {
      model: config.claudeModel,
      mcpConfigPath: config.mcpConfigPath,
    };

    this.investigationRunner = createRunnerForMode('investigation', runnerConfig);
    this.codingRunner = createRunnerForMode('coding', runnerConfig);

    const investigationProvider = getProviderForModeInfo('investigation');
    const codingProvider = getProviderForModeInfo('coding');
    console.log(`[Daemon] Using ${investigationProvider} for investigations, ${codingProvider} for coding`);

    // Initialize security guard for input/output validation
    this.securityGuard = getSecurityGuard();

    // Register error handlers to prevent unhandled 'error' events from crashing the daemon
    this.investigationRunner.on('error', (investigationId: string, error: Error) => {
      console.error(`[Daemon] ${this.investigationRunner.provider}Runner error for ${investigationId}:`, error.message);
    });
    this.codingRunner.on('error', (investigationId: string, error: Error) => {
      console.error(`[Daemon] ${this.codingRunner.provider}Runner error for ${investigationId}:`, error.message);
    });
  }

  async start(): Promise<void> {
    console.log('='.repeat(60));
    console.log('Agent0 Investigation Daemon');
    console.log('='.repeat(60));

    // Initialize worktree manager (restores existing worktrees)
    await this.sessionManager.initialize();

    // Restore session associations from worktree metadata files (.agent0.json)
    await this.restoreSessionsFromWorktrees();

    // Initialize code change coordinator
    this.coordinator = initCodeChangeCoordinator({
      botId: 'daemon',
      codingChannelId: this.config.codingChannelId || '',
      linearMockMode: this.config.linearMockMode,
      onStatusUpdate: (update) => this.publishCodeChangeStatus(update),
      onSlackPost: async (channel, threadTs, text) => {
        // For CLI testing, just log (Slack integration handled separately)
        console.log(`[CodeChange] ${text}`);
        return { ts: Date.now().toString() };
      },
      onSpawnChildAgent: async (session, repo, worktreePath, _threadTs, provider, codingSessionId) => {
        return this.spawnChildAgent({ session, repo, worktreePath, provider, codingSessionId });
      },
    });

    try {
      await this.coordinator.initialize();
      console.log('[Daemon] Code change coordinator initialized');
    } catch (error) {
      console.warn('[Daemon] Code change coordinator initialization failed:', error);
      // Continue without coordinator - investigations still work
    }

    // Warm up security guard (Ollama LLM)
    try {
      const ollamaAvailable = await this.securityGuard.isAvailable();
      if (ollamaAvailable) {
        await this.securityGuard.warmup();
        console.log('[Daemon] Security guard initialized');
      } else {
        console.warn('[Daemon] Ollama not available - security validation disabled');
      }
    } catch (error) {
      console.warn('[Daemon] Security guard warmup failed:', error);
      // Continue without security guard - but log warning
    }

    // Connect to NATS
    this.nats = await createNATSClient({
      servers: this.config.natsUrl,
      credentials: this.config.natsCredentials,
      name: 'agent0-daemon',
    });


    // Subscribe to topics
    await this.subscribeToTopics();

    // Publish initial status
    await this.publishStatus();

    // Announce daemon is ready (Slack bot waits for this before processing messages)
    const readyMessage: DaemonReadyMessage = { timestamp: Date.now() };
    await this.nats.publish(Topics.daemonReady(), readyMessage);
    console.log('[Daemon] Published daemon ready announcement');

    // Start heartbeat for Slack bot health tracking
    this.startHeartbeat();

    // Start scheduler for cron-triggered tasks
    this.scheduler = new SchedulerService(this.nats);
    await this.scheduler.start();

    // Start poll watcher for async job tracking
    this.pollWatcher = new PollWatcher(this.nats);
    await this.pollWatcher.start();

    console.log('');
    console.log('Daemon is ready and listening for investigation requests');
    console.log('='.repeat(60));

    // Handle shutdown
    process.on('SIGINT', () => this.shutdown());
    process.on('SIGTERM', () => this.shutdown());
  }

  /**
   * Restore session associations from worktree metadata files
   * Scans all worktrees and reads .agent0.json to rebuild activeInvestigations
   */
  private async restoreSessionsFromWorktrees(): Promise<void> {
    try {
      const sessions = await findAllSessions('investigation');

      for (const result of sessions) {
        const metadata = result.metadata as InvestigationMetadata;
        if (metadata.sessionId) {
          this.activeInvestigations.set(metadata.sessionId, {
            worktreeId: metadata.shortId,
            botId: metadata.botId,
          });
        }
      }

      if (sessions.length > 0) {
        console.log(`[Daemon] Restored ${sessions.length} session associations from worktrees`);
      }
    } catch (error) {
      console.warn('[Daemon] Failed to restore sessions from worktrees:', error);
    }
  }

  /**
   * Start heartbeat to notify Slack bots that daemon is alive
   * Slack bots will mark daemon as down if no heartbeat received for 60s
   */
  private startHeartbeat(): void {
    this.heartbeatInterval = setInterval(async () => {
      if (this.nats) {
        try {
          const heartbeat: DaemonReadyMessage = { timestamp: Date.now() };
          await this.nats.publish(Topics.daemonReady(), heartbeat);
        } catch (error) {
          console.error('[Daemon] Failed to publish heartbeat:', error);
        }
      }
    }, this.HEARTBEAT_INTERVAL_MS);
    console.log(`[Daemon] Started heartbeat (every ${this.HEARTBEAT_INTERVAL_MS / 1000}s)`);
  }

  private async subscribeToTopics(): Promise<void> {
    if (!this.nats) return;

    // Investigation requests
    await this.nats.subscribe<InvestigationRequest>(
      Topics.investigationRequest(),
      async (request) => {
        console.log(`[Daemon] Received investigation request: ${request.id}`);
        await this.handleInvestigationRequest(request);
      }
    );

    // Follow-up questions (wildcard subscription for all investigations)
    await this.nats.subscribe<InvestigationFollowup>(
      Topics.investigationFollowupAll(),
      async (followup) => {
        console.log(`[Daemon] Received follow-up for investigation: ${followup.id}`);
        await this.handleFollowup(followup);
      }
    );

    // Botnet relay requests
    await this.nats.subscribe<BotnetRequest>(
      Topics.botnetRequest(),
      async (request) => {
        console.log(`[Daemon] Received botnet request: ${request.requestId}`);
        await this.handleBotnetRequest(request);
      }
    );

    // Code change requests
    await this.nats.subscribe<CodeChangeRequest>(
      Topics.codeChangeRequest(),
      async (request) => {
        console.log(`[Daemon] Received code change request: ${request.id}`);
        await this.handleCodeChangeRequest(request);
      }
    );

    // Code change approvals (wildcard for all sessions)
    await this.nats.subscribe<CodeChangeApproval>(
      Topics.codeChangeApprovalAll(),
      async (approval) => {
        // Support both new sessionId and legacy coordinatorId
        const effectiveId = approval.sessionId || approval.coordinatorId;
        if (!effectiveId) {
          console.error(`[Daemon] Approval missing both sessionId and coordinatorId`);
          return;
        }
        console.log(`[Daemon] Received approval for: ${effectiveId}`);
        await this.coordinator?.handleApproval(
          effectiveId,
          approval.approved,
          approval.comment
        );
      }
    );

    // Replay requests
    await this.nats.subscribe<ReplayRequest>(
      Topics.replayRequest(),
      async (request) => {
        console.log(`[Daemon] Received replay request: ${request.replayId} for session ${request.sessionId}`);
        await this.handleReplayRequest(request);
      }
    );

    // Child agent user messages (follow-ups in coding threads)
    // Topic: agent0.codechange.{sessionId}.{repo} with type: 'user_message'
    // Use exactly 4-token pattern to avoid matching .response topics (which have 5 tokens)
    await this.nats.subscribe<{ sessionId: string; repo: string; type: string; text: string; userId: string; timestamp?: string }>(
      'agent0.codechange.*.*',  // Matches exactly agent0.codechange.{sessionId}.{repo} (4 tokens)
      async (msg, subject) => {
        // Debug: log all messages received on this subscription
        console.log(`[Daemon DEBUG] codechange message on ${subject}: type=${msg.type}, hasSessionId=${!!msg.sessionId}, keys=${Object.keys(msg).join(',')}`);

        if (msg.type === 'user_message') {
          // Deduplication check - use sessionId:repo:timestamp as unique key
          const dedupKey = `${msg.sessionId}:${msg.repo}:${msg.timestamp || Date.now()}`;
          if (this.recentlyProcessedFollowups.has(dedupKey)) {
            console.log(`[Daemon] Skipping duplicate follow-up: ${dedupKey}`);
            return;
          }
          this.recentlyProcessedFollowups.add(dedupKey);
          setTimeout(() => this.recentlyProcessedFollowups.delete(dedupKey), this.FOLLOWUP_DEDUP_TTL_MS);

          console.log(`[Daemon] Received child agent follow-up: ${msg.sessionId}/${msg.repo}: ${msg.text}`);
          await this.handleChildAgentFollowup({ sessionId: msg.sessionId, repo: msg.repo, text: msg.text, userId: msg.userId });
        }
      }
    );

    // Unified session follow-up messages (for both investigations and child agents)
    // Topic: agent0.session.{sessionId}.followup
    await this.nats.subscribe<{ sessionId: string; text: string; userId: string; repo?: string; roles?: string[] }>(
      Topics.sessionFollowupAll(),
      async (msg) => {
        console.log(`[Daemon] Received unified session follow-up: ${msg.sessionId}`);
        await this.handleUnifiedFollowup({ sessionId: msg.sessionId, text: msg.text, userId: msg.userId, repo: msg.repo, roles: msg.roles });
      }
    );

    // Admin: set Figma OAuth token (Slack bot -> Daemon writes .credentials.json)
    await this.nats.subscribe<{ payload: string; userId: string; channel: string }>(
      Topics.adminSetFigmaToken(),
      async (msg) => {
        console.log(`[Daemon] Received set-figma-token from user ${msg.userId}`);
        await this.handleSetFigmaToken(msg.payload, msg.userId);
      }
    );

    // List skills (request/reply: Slack bot -> Daemon)
    await this.nats.respondTo(
      Topics.skillsList(),
      async () => {
        console.log('[Daemon] Received list skills request');
        const { SkillLoader } = await import('./skill-loader');
        const loader = new SkillLoader();
        await loader.refresh();
        const manifestPath = path.join(loader.repoPath, 'manifest.json');
        const raw = fs.readFileSync(manifestPath, 'utf-8');
        const manifest = JSON.parse(raw);
        const skills = Object.entries(manifest.skills).map(([name, skill]: [string, any]) => ({
          name,
          description: skill.description,
          modes: skill.modes,
          repos: skill.repos,
          envAvailable: skill.requiredEnvVars.every((v: string) => !!process.env[v]),
          missingEnvVars: skill.requiredEnvVars.filter((v: string) => !process.env[v]),
        }));
        console.log(`[Daemon] Returning ${skills.length} skills`);
        return { skills };
      }
    );

    // Skill validation — readiness checks (request/reply: Slack bot -> Daemon)
    await this.nats.respondTo<{ skillName?: string }, any>(
      Topics.skillsValidate(),
      async (req) => {
        console.log(`[Daemon] Received skill validation request${req.skillName ? ` for "${req.skillName}"` : ''}`);
        const { SkillLoader } = await import('./skill-loader');
        const { SkillValidator } = await import('./skill-validator');
        const loader = new SkillLoader();
        await loader.refresh();
        const validator = new SkillValidator(loader);
        const report = await validator.validate(req.skillName);
        console.log(`[Daemon] Skill validation complete: ${report.passed}/${report.totalSkills} passed (${report.durationMs}ms)`);
        return report;
      }
    );

    // Skill test — readiness + integration test via Claude CLI (request/reply: Slack bot -> Daemon)
    await this.nats.respondTo<{ skillName?: string }, any>(
      Topics.skillsTest(),
      async (req) => {
        console.log(`[Daemon] Received skill test request${req.skillName ? ` for "${req.skillName}"` : ''}`);
        const { SkillLoader } = await import('./skill-loader');
        const { SkillValidator } = await import('./skill-validator');
        const loader = new SkillLoader();
        await loader.refresh();
        const validator = new SkillValidator(loader);
        const report = await validator.test(req.skillName);
        console.log(`[Daemon] Skill test complete: ${report.passed}/${report.totalSkills} passed, integration: ${report.integration.ran ? `${report.integration.results.filter(r => r.passed).length}/${report.integration.results.length}` : 'skipped'} (${report.durationMs}ms)`);
        return report;
      }
    );

    // Session lookup handler (for Slack bot to query sessions by threadTs, sessionId, etc.)
    await this.nats.respondTo<SessionLookupRequest, SessionLookupResponse>(
      Topics.sessionLookup(),
      async (request) => {
        return handleSessionLookup(request);
      }
    );

    // Session update handler (for Slack bot to update session metadata)
    await this.nats.respondTo<SessionUpdateRequest, SessionUpdateResponse>(
      Topics.sessionUpdate(),
      async (request) => {
        return handleSessionUpdate(request);
      }
    );

    // Context file read/write — memory-service uses these to manage
    // /root/.claude/{directives,operational-context,tasks/lessons,user-prefs/*}.md on the daemon pod
    const contextDir = process.env.CONTEXT_FILE_DIR || '/root/.claude';
    const SLACK_ID_RE = /^U[A-Z0-9]{8,}$/;
    const ALLOWED_TOP_LEVEL = new Set(['directives.md', 'operational-context.md', 'lessons.md']);
    const isAllowedContextFile = (file: string): boolean => {
      if (ALLOWED_TOP_LEVEL.has(file)) return true;
      const match = file.match(/^user-prefs\/([^/]+)\.md$/);
      return !!match && SLACK_ID_RE.test(match[1]);
    };

    await this.nats.respondTo<ContextFileReadRequest, ContextFileReadResponse>(
      Topics.contextFileRead(),
      async (req) => {
        if (!isAllowedContextFile(req.file)) {
          return { success: false, error: `File not allowed: ${req.file}` };
        }
        try {
          const filePath = path.join(contextDir, req.file);
          if (!fs.existsSync(filePath)) {
            return { success: true, content: '' };
          }
          const content = fs.readFileSync(filePath, 'utf-8');
          return { success: true, content };
        } catch (err) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    );

    await this.nats.respondTo<ContextFileWriteRequest, ContextFileWriteResponse>(
      Topics.contextFileWrite(),
      async (req) => {
        if (!isAllowedContextFile(req.file)) {
          return { success: false, error: `File not allowed: ${req.file}` };
        }
        try {
          const filePath = path.join(contextDir, req.file);
          const dir = path.dirname(filePath);
          if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
          }
          fs.writeFileSync(filePath, req.content, 'utf-8');
          console.log(`[Daemon] Wrote ${req.file} (${req.content.length} bytes)`);
          return { success: true, bytesWritten: req.content.length };
        } catch (err) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    );

    console.log('[Daemon] Subscribed to NATS topics');
  }

  private async handleInvestigationRequest(request: InvestigationRequest): Promise<void> {
    if (!this.nats) return;

    try {
      // Security: Validate input before processing (skip if admin already reviewed)
      if (request.adminReleased) {
        console.log(`[Daemon] Skipping security check — admin released query ${request.id}`);
      } else {
        const inputValidation = await this.securityGuard.validateInput(request.prompt, request.slackUserId);
        if (!inputValidation.safe) {
          console.log(`[Daemon] Input blocked by security guard: ${inputValidation.reason}`);
          const errorResponse: InvestigationResponseChunk = {
            id: request.id,
            botId: request.botId,
            chunk: `:warning: Request blocked: ${inputValidation.reason}`,
            chunkType: 'error',
            chunkIndex: 0,
            isComplete: true,
            timestamp: new Date().toISOString(),
          };
          await this.nats.publish(Topics.investigationResponse(request.id), errorResponse);
          return;
        }
      }

      // Refresh agentskills repo (non-fatal, uses cached if pull fails)
      if (this.investigationRunner && 'getSkillLoader' in this.investigationRunner) {
        await (this.investigationRunner as any).getSkillLoader().refresh();
      }

      // Ensure all repos are on their default branch before investigation
      // (a previous investigation's Bash commands may have left a repo on the wrong branch)
      await this.sessionManager.ensureReposOnDefaultBranch();

      // Refresh directives from git (picks up changes from other environments)
      try {
        await this.nats!.request<MemorySyncDirectivesRequest, MemorySyncDirectivesResponse>(
          Topics.memorySyncDirectives(),
          { action: 'refresh', slackUserId: request.slackUserId },
          { timeout: 5000 }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Daemon] Directive refresh unavailable: ${msg} - continuing with local`);
      }

      // Request memory context from memory service (NATS request/reply)
      // Graceful fallback: investigation proceeds without context if service is down or times out
      const queryForMemory = request.prompt;
      const queryPreview = queryForMemory.length > 60 ? `${queryForMemory.slice(0, 60)}...` : queryForMemory;
      console.log(`[Daemon] Requesting memory context for query: "${queryPreview}"`);
      let memoryContext: string | undefined;
      try {
        const searchResponse = await this.nats!.request<
          MemoryDaemonSearchRequest,
          MemoryDaemonSearchResponse
        >(Topics.memoryDaemonSearch(), { query: queryForMemory }, { timeout: 5000 });
        if (searchResponse.memoryContext) {
          memoryContext = searchResponse.memoryContext;
          console.log(
            `[Daemon] Memory search OK: ${searchResponse.resultCount} results (${searchResponse.durationMs}ms)`
          );
        } else {
          console.log(
            `[Daemon] Memory search OK: 0 results (${searchResponse.durationMs}ms) - no context added`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[Daemon] Memory search unavailable (query: "${queryPreview}"): ${msg} - continuing without context`
        );
      }

      // Add memory context and user identity to investigation context
      const enrichedContext: InvestigationContext = {
        ...request.context,
        memoryContext,
        slackUserId: request.slackUserId,
        slackUserName: request.slackUserName,
        slackUserEmail: request.slackUserEmail,
      };

      // Investigations run from /repos level (no worktree needed)
      // Metadata is stored in /repos/sessions/investigation-{shortId}/
      const worktree = await this.sessionManager.acquireForInvestigation(request.id);
      this.activeInvestigations.set(request.id, { worktreeId: worktree.id, botId: request.botId });

      // Write session metadata immediately so follow-ups work even if daemon restarts mid-investigation
      const shortId = request.id.substring(0, 8);
      const metadataDir = path.join(this.config.worktreeBasePath || '/repos', 'sessions', `investigation-${shortId}`);
      if (!fs.existsSync(metadataDir)) {
        fs.mkdirSync(metadataDir, { recursive: true });
      }
      // Snapshot directives hash so followups can detect changes
      let directivesHash: string | undefined;
      try {
        const ctxDir = process.env.CONTEXT_FILE_DIR || '/root/.claude';
        const directivesPath = path.join(ctxDir, 'directives.md');
        if (fs.existsSync(directivesPath)) {
          const content = fs.readFileSync(directivesPath, 'utf-8');
          directivesHash = crypto.createHash('md5').update(content).digest('hex');
        }
      } catch { /* non-fatal */ }

      const metadata: InvestigationMetadata = {
        type: 'investigation',
        sessionId: request.id,
        shortId,
        botId: request.botId,
        slackThreadTs: request.slackThreadTs,
        slackChannel: request.slackChannel,
        slackUserId: request.slackUserId,
        slackUserName: request.slackUserName,
        slackUserEmail: request.slackUserEmail,
        app: request.app,
        prompt: request.prompt,
        directivesHash,
        coordinators: [],
        activeCoordinatorId: null,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        roles: request.roles,
      };
      fs.writeFileSync(
        path.join(metadataDir, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );
      console.log(`[Daemon] Wrote investigation metadata to ${metadataDir}`);

      // Start Claude session
      const chunkIndex = { value: 0 };

      await this.investigationRunner.startSession({
        sessionId: request.id,
        worktreePath: worktree.path,
        prompt: request.prompt,
        app: request.app,
        context: enrichedContext,
        mode: 'investigation',
        userRoles: request.roles,
      }, async (chunk: StreamChunk) => {
          // Only send text and status chunks to Slack (skip tool_use, tool_result, etc.)
          if (chunk.type !== 'text' && chunk.type !== 'status' && chunk.type !== 'complete' && chunk.type !== 'error') {
            return; // Skip internal chunk types
          }

          // Stream chunk back via NATS
          const response: InvestigationResponseChunk = {
            id: request.id,
            botId: request.botId,
            chunk: chunk.content,
            chunkType: chunk.type === 'complete' ? 'text' : chunk.type as 'text' | 'status' | 'error',
            chunkIndex: chunkIndex.value++,
            isComplete: chunk.type === 'complete',
            worktreePath: worktree.path,
            timestamp: chunk.timestamp.toISOString(),
          };

          await this.nats?.publish(
            Topics.investigationResponse(request.id),
            response
          );

          // If complete, publish completion message
          if (chunk.type === 'complete') {
            const complete: InvestigationComplete = {
              id: request.id,
              botId: request.botId,
              success: !chunk.content.includes('error'),
              summary: chunk.content,
              duration: Date.now() - new Date(request.createdAt).getTime(),
              worktreePath: worktree.path,
              timestamp: new Date().toISOString(),
            };

            await this.nats?.publish(
              Topics.investigationComplete(request.id),
              complete
            );

            // Notify memory service that investigation is complete (for ingestion)
            const memoryComplete: MemoryInvestigationComplete = {
              channel: request.slackChannel,
              threadTs: request.slackThreadTs,
              sessionId: request.id,
              summary: chunk.content,
              timestamp: new Date().toISOString(),
            };
            await this.nats?.publish(
              Topics.memoryInvestigationComplete(),
              memoryComplete
            );
            console.log(`[Daemon] Notified memory service of investigation complete: ${request.id}`);

            // Update lastUsedAt on completion (metadata was written at investigation start)
            const completedMetadataPath = path.join(this.config.worktreeBasePath || '/repos', 'sessions', `investigation-${request.id.substring(0, 8)}`, '.agent0.json');
            try {
              const existing = JSON.parse(fs.readFileSync(completedMetadataPath, 'utf-8'));
              existing.lastUsedAt = new Date().toISOString();
              fs.writeFileSync(completedMetadataPath, JSON.stringify(existing, null, 2));
            } catch {
              // Metadata file should exist from investigation start, but don't fail if missing
            }
          }
        }
      );
    } catch (error) {
      console.error(`[Daemon] Investigation ${request.id} failed:`, error);

      // Publish error
      const errorResponse: InvestigationComplete = {
        id: request.id,
        botId: request.botId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
        duration: 0,
        worktreePath: '',
        timestamp: new Date().toISOString(),
      };

      await this.nats?.publish(
        Topics.investigationComplete(request.id),
        errorResponse
      );
    }
  }

  private async handleFollowup(followup: InvestigationFollowup): Promise<void> {
    if (!this.nats) return;

    console.log(`[Daemon] Handling follow-up for investigation ${followup.id} (bot: ${followup.botId})`);

    // Security: Validate followup input
    const inputValidation = await this.securityGuard.validateInput(followup.prompt, followup.slackUserId);
    if (!inputValidation.safe) {
      console.log(`[Daemon] Followup blocked by security guard: ${inputValidation.reason}`);
      const errorResponse: InvestigationResponseChunk = {
        id: followup.id,
        botId: followup.botId,
        chunk: `:warning: Request blocked: ${inputValidation.reason}`,
        chunkType: 'error',
        chunkIndex: 0,
        isComplete: true,
        timestamp: new Date().toISOString(),
      };
      await this.nats.publish(Topics.investigationResponse(followup.id), errorResponse);
      return;
    }

    // Use botId from the follow-up message (works even after daemon restart)
    // Fall back to stored state if available (for backwards compatibility)
    const investigationInfo = this.activeInvestigations.get(followup.id);
    const botId = followup.botId || investigationInfo?.botId;

    if (!botId) {
      console.error(`[Daemon] No botId found for follow-up ${followup.id}`);
      return;
    }

    // Check if this is a plan creation request (for code change transition)
    const isPlanCreation = followup.metadata?.type === 'plan_creation';
    let plansWorktreePath: string | undefined;
    // Prepend memory search preamble to investigation followups so the model
    // re-searches memory for the new question and includes Related Issues / Who To Ask
    let modifiedPrompt = isPlanCreation ? followup.prompt : buildFollowupPreamble({
      slackUserId: followup.slackUserId,
      slackUserName: followup.slackUserName,
    }) + followup.prompt;
    let allowEditForPlans = false;

    // Refresh directives + user prefs from git (picks up cross-environment changes)
    if (followup.slackUserId && followup.slackUserId !== 'system') {
      try {
        await this.nats!.request<MemorySyncDirectivesRequest, MemorySyncDirectivesResponse>(
          Topics.memorySyncDirectives(),
          { action: 'refresh', slackUserId: followup.slackUserId },
          { timeout: 5000 }
        );
      } catch { /* non-fatal: continue with local state */ }
    }

    // Only inject updated directives/prefs if they changed since session start
    // (Claude already has the original directives in its resumed context)
    if (followup.slackUserId && followup.slackUserId !== 'system') {
      const shortId = followup.id.substring(0, 8);
      const metadataPath = path.join(this.config.worktreeBasePath || '/repos', 'sessions', `investigation-${shortId}`, '.agent0.json');
      let sessionCreatorId: string | undefined;
      let savedDirectivesHash: string | undefined;
      try {
        if (fs.existsSync(metadataPath)) {
          const meta = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'));
          sessionCreatorId = meta.slackUserId;
          savedDirectivesHash = meta.directivesHash;
        }
      } catch { /* non-fatal */ }

      // Check if directives changed since session start
      const ctxDir = process.env.CONTEXT_FILE_DIR || '/root/.claude';
      const directivesPath = path.join(ctxDir, 'directives.md');
      let directivesChanged = false;
      try {
        if (fs.existsSync(directivesPath) && savedDirectivesHash) {
          const currentContent = fs.readFileSync(directivesPath, 'utf-8');
          const currentHash = crypto.createHash('md5').update(currentContent).digest('hex');
          directivesChanged = currentHash !== savedDirectivesHash;
          if (directivesChanged) {
            modifiedPrompt = `[UPDATED DIRECTIVES — these have changed since this session started, use the latest version below]\n${currentContent}\n\n` + modifiedPrompt;
            console.log(`[Daemon] Directives changed since session start — injecting updated content`);
          }
        }
      } catch { /* non-fatal */ }

      // If different user, prepend their identity and prefs
      if (sessionCreatorId && sessionCreatorId !== followup.slackUserId) {
        const userParts: string[] = [];
        if (followup.slackUserName) userParts.push(followup.slackUserName);
        if (followup.slackUserEmail) userParts.push(followup.slackUserEmail);
        const userLabel = userParts.length > 0 ? `${userParts.join(', ')} (${followup.slackUserId})` : followup.slackUserId;

        let userPrefBlock = '';
        const userPrefsPath = path.join(ctxDir, 'user-prefs', `${followup.slackUserId}.md`);
        try {
          if (fs.existsSync(userPrefsPath)) {
            const prefs = fs.readFileSync(userPrefsPath, 'utf-8').trim();
            const hasEntries = prefs.split('\n').some(l => l.startsWith('- '));
            if (hasEntries) {
              userPrefBlock = `\nTheir preferences:\n${prefs}\n`;
            }
          }
        } catch { /* non-fatal */ }

        const preamble = `[Note: This message is from ${userLabel}, not the session creator.]${userPrefBlock}\n`;
        modifiedPrompt = preamble + modifiedPrompt;
        console.log(`[Daemon] Followup from different user: ${followup.slackUserId} (session creator: ${sessionCreatorId})`);
      }
    }

    if (isPlanCreation) {
      console.log(`[Daemon] Plan creation request for investigation ${followup.id}`);

      // Get investigation result: prefer metadata from Slack bot, fall back to reading the log file
      let investigationResult = followup.metadata?.investigationResult;
      if (!investigationResult) {
        investigationResult = this.readInvestigationResultFromLog(followup.id);
        if (investigationResult) {
          console.log(`[Daemon] Read investigation result from log file (${investigationResult.length} chars)`);
        }
      }

      // Check if the investigation already created Linear tickets or a plan PR
      const existingTickets = this.extractExistingTicketsFromInvestigation(investigationResult);
      let existingPlanPr = this.extractExistingPlanPrFromInvestigation(investigationResult);

      // Fallback: if no plan PR was found in the investigation text, search open PRs by ticket identifiers
      if (!existingPlanPr && existingTickets.length > 0) {
        try {
          const { execSync } = await import('child_process');
          const searchQuery = existingTickets.join(' OR ');
          const result = execSync(
            `gh pr list --repo fanatics-live/plans --state open --search "${searchQuery}" --json url -q '.[0].url'`,
            { encoding: 'utf-8', stdio: 'pipe' }
          ).trim();
          if (result) {
            existingPlanPr = result;
            console.log(`[Daemon] Found existing plan PR via ticket search: ${existingPlanPr}`);
          }
        } catch (err) {
          console.warn(`[Daemon] Failed to search for existing plan PRs:`, err);
        }
      }

      if (existingPlanPr) {
        // Plan already exists — reuse it instead of creating a new one
        console.log(`[Daemon] Existing plan PR detected: ${existingPlanPr}, skipping plan creation`);

        // Extract branch name from the PR so we can create the worktree with the plan files
        let planBranch: string | null = null;
        const prNumber = existingPlanPr.match(/\/pull\/(\d+)/)?.[1];
        if (prNumber) {
          try {
            const { execSync } = await import('child_process');
            planBranch = execSync(
              `gh pr view ${prNumber} --repo fanatics-live/plans --json headRefName -q .headRefName`,
              { encoding: 'utf-8', stdio: 'pipe' }
            ).trim();
            console.log(`[Daemon] Resolved plan PR #${prNumber} branch: ${planBranch}`);
          } catch (err) {
            console.warn(`[Daemon] Failed to resolve branch for plan PR #${prNumber}:`, err);
          }
        }

        // Create plans worktree from the existing branch (for coordinator metadata)
        try {
          plansWorktreePath = await this.sessionManager.createPlansWorktree(followup.id, planBranch || undefined);
          console.log(`[Daemon] Created plans worktree from existing branch: ${plansWorktreePath}`);
        } catch (error) {
          console.error(`[Daemon] Failed to create plans worktree:`, error);
        }

        // Read-only prompt: Claude just confirms existing plan and tickets
        const ticketList = existingTickets.length > 0
          ? `\nLinear tickets already created: ${existingTickets.join(', ')}\nDo NOT create new Linear tickets. Include ALL of these ticket identifiers in your response.`
          : '';

        modifiedPrompt = `A plan PR already exists for this request: ${existingPlanPr}${ticketList}

Do NOT create a new plan PR. Do NOT write any files. Do NOT create new Linear tickets.
Review the existing plan PR and provide a brief summary of what it contains.

Include "Created plan PR: ${existingPlanPr}" in your response.
After creating the plan, include "Plans worktree: ${plansWorktreePath || 'N/A'}" in your response.

${followup.prompt}`;
        // allowEditForPlans stays false — no Edit/Write needed
      } else {
        // No existing plan — create a new one
        try {
          plansWorktreePath = await this.sessionManager.createPlansWorktree(followup.id);
          console.log(`[Daemon] Created plans worktree: ${plansWorktreePath}`);
          allowEditForPlans = true;

          // Build ticket-aware preamble
          const ticketPreamble = existingTickets.length > 0
            ? `EXISTING TICKETS: The following Linear tickets were ALREADY CREATED during the investigation phase: ${existingTickets.join(', ')}
Do NOT create new Linear tickets. Use these existing ticket identifiers for the plan.
Reference ALL of them in your plan and final output.`
            : `TICKET SPLITTING RULES:
- Changes in DIFFERENT repos MUST be separate Linear tickets (e.g., a live-api fix and a live-web fix = 2 tickets).
- Changes in the SAME repo MAY be combined into one ticket if they are tightly coupled, but err on the side of more tickets if they are distinct, independent changes.
- Each ticket should be a self-contained unit of work that one coding agent can implement independently.
- Create ONE plan PR containing ALL plan files — one markdown file per ticket (e.g., irb-100-fix-nil-handling.md, lbw-200-add-placeholder.md).
- List ALL created ticket identifiers in your final response so the system can extract them.`;

          // Prepend the plans worktree path and planning-only constraints
          modifiedPrompt = `IMPORTANT: The plans repo worktree for this session is at: ${plansWorktreePath}
The PLANS_DIR environment variable is set to this path.
After creating the plan, include "Plans worktree: ${plansWorktreePath}" in your response.

PLANNING MODE ONLY — Do NOT implement code changes, modify source repos, or raise PRs against source repos.
Use the Write tool to create plan files under ${plansWorktreePath}. Write is scoped to this directory only.
Implementation is handled by a separate coding agent after the plan is approved.

${ticketPreamble}

${followup.prompt}`;
        } catch (error) {
          console.error(`[Daemon] Failed to create plans worktree:`, error);
          // Continue without worktree - will use shared plans repo (may conflict with concurrent investigations)
        }
      }
    } else {
      // For non-plan-creation followups, check if a plans worktree already exists
      // This allows users to modify the plan after it's been created
      const shortId = followup.id.substring(0, 8);
      const existingPlansWorktree = `/repos/sessions/plans-${shortId}`;
      try {
        const fs = await import('fs/promises');
        await fs.access(existingPlansWorktree);
        plansWorktreePath = existingPlansWorktree;
        allowEditForPlans = true;
        console.log(`[Daemon] Found existing plans worktree: ${plansWorktreePath}, enabling Edit/Write`);

        // Add planning-only constraint so followups can't bypass into direct implementation
        modifiedPrompt = `PLANNING MODE ONLY — You may ONLY modify the plan in the plans worktree at: ${plansWorktreePath}
Do NOT implement code changes, modify source repos, or raise PRs against source repos.
Implementation is handled by a separate coding agent after the plan is approved.

${modifiedPrompt}`;
      } catch {
        // No existing plans worktree - check if there's an active coordinator session
        // in awaiting_approval status. If so, enable allowEditForPlans so re-emit fires on completion.
        // Note: Use getSession() because followup.id IS the session ID for code change requests,
        // not getSessionByInvestigationId() which looks for parent investigation ID.
        const coordinatorSession = this.coordinator?.getSession(followup.id);
        if (coordinatorSession && coordinatorSession.status === 'awaiting_approval') {
          allowEditForPlans = true;
          console.log(`[Daemon] Follow-up during awaiting_approval for coordinator ${coordinatorSession.id}, will re-emit status on completion`);
        }
      }
    }

    const chunkIndex = { value: 0 };
    let fullResponse = '';  // Accumulate response for plan creation
    let planCreationDone = false;  // Guard against duplicate processing

    // With --session-id, followup.id IS the session ID we can resume with directly
    // Look up worktree path from metadata file for the working directory
    const sessionLookup = await findSession(followup.id);

    // Investigations run from /repos (shared directory), not their metadata directory
    // Child agents and coordinators have their own worktrees
    let worktreePath: string;
    if (sessionLookup?.metadata.type === 'investigation') {
      worktreePath = '/repos';
    } else {
      worktreePath = sessionLookup?.worktreePath || '/repos';
    }
    console.log(`[Daemon] Resuming session ${followup.id} (type: ${sessionLookup?.metadata.type || 'unknown'}, path: ${worktreePath})`);

    await this.investigationRunner.resumeSession({
      sessionId: followup.id,
      prompt: modifiedPrompt,
      worktreePathOverride: worktreePath,
      additionalDirs: plansWorktreePath ? [plansWorktreePath] : undefined,
      allowEdit: allowEditForPlans,
      userRoles: followup.roles,
    }, async (chunk: StreamChunk) => {
        // Only send text and status chunks to Slack (skip tool_use, tool_result, etc.)
        if (chunk.type !== 'text' && chunk.type !== 'status' && chunk.type !== 'complete' && chunk.type !== 'error') {
          return; // Skip internal chunk types
        }

        // Accumulate response for plan creation
        if (isPlanCreation && chunk.type === 'text') {
          fullResponse += chunk.content;
        }

        // For plan creation, check completion and parse the marker-formatted response
        // Guard against duplicate processing (multiple complete events)
        if (isPlanCreation && chunk.type === 'complete' && !planCreationDone) {
          planCreationDone = true;  // Prevent duplicate processing
          fullResponse += chunk.content;
          // Parse marker response and start code change workflow
          await this.handlePlanCreation({
            investigationId: followup.id,
            botId,
            response: fullResponse,
            investigationInfo: {
              slackChannel: followup.slackChannel,
              slackThreadTs: followup.slackThreadTs,
              slackUserId: followup.slackUserId,
              slackUserName: followup.slackUserName,
              investigationResult: followup.metadata?.investigationResult,
              plansWorktreePath,
            },
          });
        }

        // For plan modification followups (not initial creation), re-emit approval status
        // so the approval buttons are shown again after the user's changes are applied
        if (allowEditForPlans && !isPlanCreation && chunk.type === 'complete' && !planCreationDone) {
          planCreationDone = true;  // Reuse guard to prevent duplicate processing
          if (this.coordinator) {
            // followup.id is the investigation session ID; look up coordinator by both
            const session = this.coordinator.getSession(followup.id)
              || this.coordinator.getSessionByInvestigationId(followup.id);
            if (session && session.status === 'awaiting_approval') {
              console.log(`[Daemon] Plan modification followup complete, re-emitting approval status for ${session.id}`);
              this.coordinator.reEmitAwaitingApproval(session.id);
            }
          }
        }

        const response: InvestigationResponseChunk = {
          id: followup.id,
          botId,
          chunk: chunk.content,
          chunkType: chunk.type === 'complete' ? 'text' : chunk.type as 'text' | 'status' | 'error',
          chunkIndex: chunkIndex.value++,
          isComplete: chunk.type === 'complete',
          timestamp: chunk.timestamp.toISOString(),
        };

        await this.nats?.publish(
          Topics.investigationResponse(followup.id),
          response
        );
      });
  }

  /**
   * Handle plan creation from investigation follow-up
   *
   * Claude uses skills to create the ticket and plan directly:
   * - linear-api skill creates the Linear ticket
   * - create-plan skill creates the plan PR
   *
   * This method extracts the ticket identifier and plan PR URL from
   * Claude's natural language response (e.g., "Created Linear ticket: IRB-123...")
   */
  private async handlePlanCreation(params: {
    investigationId: string;
    botId: string;
    response: string;
    investigationInfo?: { slackChannel?: string; slackThreadTs?: string; slackUserId?: string; slackUserName?: string; investigationResult?: string; plansWorktreePath?: string };
  }): Promise<void> {
    const { investigationId, botId, response, investigationInfo } = params;
    console.log(`[Daemon] Extracting ticket/plan info from response (${response.length} chars)`);

    // Extract ticket identifiers and plan PR URL from natural language response
    const extracted = this.extractTicketAndPlan(response);

    // Validate all extracted tickets against the Linear API
    const validatedTickets: LinearTicket[] = [];
    const invalidTickets: string[] = [];
    for (const id of extracted.ticketIdentifiers) {
      const ticket = await this.validateTicketWithLinear(id);
      if (ticket) {
        validatedTickets.push(ticket);
      } else {
        invalidTickets.push(id);
      }
    }

    if (invalidTickets.length > 0) {
      console.warn(`[Daemon] Tickets not found in Linear: ${invalidTickets.join(', ')}`);
    }

    if (validatedTickets.length === 0) {
      const reason = extracted.ticketIdentifiers.length > 0
        ? `extracted ${extracted.ticketIdentifiers.map(t => `\`${t}\``).join(', ')} from Claude's response but none exist in Linear`
        : `could not find any ticket identifiers in Claude's response`;
      console.warn(`[Daemon] No valid Linear tickets — ${reason}`);

      const errorResponse: InvestigationResponseChunk = {
        id: investigationId,
        botId,
        chunk: `:warning: No valid Linear tickets found — ${reason}.\n\nPlease create a Linear ticket manually and re-run the code change request with the ticket ID.`,
        chunkType: 'text',
        chunkIndex: 999,
        isComplete: true,
        timestamp: new Date().toISOString(),
      };
      await this.nats?.publish(Topics.investigationResponse(investigationId), errorResponse);
      return;
    }

    const plansWorktreePath = investigationInfo?.plansWorktreePath || extracted.plansWorktreePath || undefined;

    console.log(`[Daemon] Extracted from response:`);
    console.log(`[Daemon]   Tickets (${validatedTickets.length}): ${validatedTickets.map(t => t.identifier).join(', ')}`);
    if (invalidTickets.length > 0) {
      console.log(`[Daemon]   Invalid tickets: ${invalidTickets.join(', ')}`);
    }
    console.log(`[Daemon]   Plan PR: ${extracted.planPrUrl || '(not found)'}`);
    console.log(`[Daemon]   Plans worktree: ${plansWorktreePath || '(not found)'}`);

    // If coordinator is available, create one coordinator session per validated ticket
    if (this.coordinator && investigationInfo) {
      const planText = extracted.planPrUrl
        ? `See the implementation plan at: ${extracted.planPrUrl}`
        : 'Implementation details in the Linear ticket.';

      // Post overview summary FIRST so it appears before per-ticket approval messages
      const ticketLinks = validatedTickets.map(t =>
        t.url ? `<${t.url}|${t.identifier}>` : t.identifier
      );
      const planLink = extracted.planPrUrl
        ? `<${extracted.planPrUrl}|Plan PR>`
        : '(plan PR not found)';

      const overviewSummary = `:white_check_mark: Ready to implement ${ticketLinks.join(', ')}\n\n${planLink}\n\n:rocket: Approve each ticket below to start its coding agent.`;

      const overviewResponse: InvestigationResponseChunk = {
        id: investigationId,
        botId,
        chunk: overviewSummary,
        chunkType: 'text',
        chunkIndex: 998,
        isComplete: false,
        timestamp: new Date().toISOString(),
      };
      await this.nats?.publish(Topics.investigationResponse(investigationId), overviewResponse);

      const startedTickets: string[] = [];
      const failedTickets: string[] = [];

      for (const ticket of validatedTickets) {
        try {
          const request: CodeChangeRequest = {
            id: uuidv4(),
            botId,
            slackUserId: investigationInfo.slackUserId || 'unknown',
            slackUserName: investigationInfo.slackUserName || 'unknown',
            slackChannel: investigationInfo.slackChannel || '',
            slackThreadTs: investigationInfo.slackThreadTs || '',
            prompt: `Implement changes for ${ticket.identifier}`,
            repos: extracted.repos as AppContext[],
            investigationId,
            investigationContext: investigationInfo.investigationResult,
            ticketTitle: ticket.identifier,
            plansWorktreePath,
            createdAt: new Date().toISOString(),
          };

          const session = await this.coordinator.handleCodeChangeRequest(request);

          await this.coordinator.completePlanning(session.id, {
            text: planText,
            title: ticket.identifier,
            prUrl: extracted.planPrUrl || undefined,
            ticketIdentifier: ticket.identifier,
          });

          startedTickets.push(ticket.identifier);
          console.log(`[Daemon] Coordinator session started for ${ticket.identifier} (session: ${session.id})`);
        } catch (error) {
          console.error(`[Daemon] Failed to start coordinator for ${ticket.identifier}:`, error);
          failedTickets.push(ticket.identifier);
        }
      }

      // Post completion signal (and any failure warnings)
      let completionText = '';
      if (failedTickets.length > 0) {
        completionText = `:warning: Failed to start: ${failedTickets.join(', ')}`;
      }

      const confirmResponse: InvestigationResponseChunk = {
        id: investigationId,
        botId,
        chunk: completionText,
        chunkType: 'text',
        chunkIndex: 999,
        isComplete: true,
        timestamp: new Date().toISOString(),
      };
      await this.nats?.publish(Topics.investigationResponse(investigationId), confirmResponse);
    } else {
      console.warn(`[Daemon] Coordinator not available`);
      const summaryResponse: InvestigationResponseChunk = {
        id: investigationId,
        botId,
        chunk: `:information_source: Tickets found: ${validatedTickets.map(t => t.identifier).join(', ')}\n\n_Note: Code change coordinator not configured._`,
        chunkType: 'text',
        chunkIndex: 999,
        isComplete: true,
        timestamp: new Date().toISOString(),
      };
      await this.nats?.publish(Topics.investigationResponse(investigationId), summaryResponse);
    }
  }

  /**
   * Extract ticket identifier and plan PR URL from Claude's natural language response
   *
   * Looks for patterns like:
   * - "Created Linear ticket: IRB-123 (https://linear.app/...)"
   * - "Created plan PR: https://github.com/fanatics-live/plans/pull/..."
   * - "Plans worktree: /repos/sessions/plans-abc12345"
   * - Ticket identifiers: IRB-123, LBB-456, LBW-789, BEC-101, MKT-202
   */
  private extractTicketAndPlan(response: string): {
    ticketIdentifiers: string[];
    ticketUrl: string | null;
    planPrUrl: string | null;
    plansWorktreePath: string | null;
    repos: string[];
  } {
    const VALID_REPOS = ['live-api', 'live-web', 'collect-web', 'unified-seller-tools', 'data-dbt-airflow', 'back-office-go', 'live-os', 'pwcc', 'product-sync-service', 'umbrella', 'fanatics-live-ios', 'fanatics-live-android', 'sensu', 'fanatics-botnet', 'agentskills'];

    // Extract all ticket identifiers — any Linear-style prefix (2-5 uppercase letters + dash + number)
    const ticketPattern = /\b([A-Z]{2,5})-(\d+)\b/g;
    const ticketIdentifiers = [...new Set(
      Array.from(response.matchAll(ticketPattern), m => m[0])
    )];

    // Extract Linear URL
    const linearUrlPattern = /https:\/\/linear\.app\/[^\s)]+/i;
    const linearUrlMatch = response.match(linearUrlPattern);
    const ticketUrl = linearUrlMatch ? linearUrlMatch[0] : null;

    // Extract plan PR URL (GitHub plans repo)
    const planPrPattern = /https:\/\/github\.com\/fanatics-live\/plans\/pull\/\d+/i;
    const planPrMatch = response.match(planPrPattern);
    const planPrUrl = planPrMatch ? planPrMatch[0] : null;

    // Extract plans worktree path
    const plansWorktreePattern = /Plans worktree:\s*(\/[^\s]+)/i;
    const plansWorktreeMatch = response.match(plansWorktreePattern);
    const plansWorktreePath = plansWorktreeMatch ? plansWorktreeMatch[1] : null;

    // Extract repos mentioned in the response
    const repos = VALID_REPOS.filter(repo => response.toLowerCase().includes(repo));

    return {
      ticketIdentifiers,
      ticketUrl,
      planPrUrl,
      plansWorktreePath,
      repos,
    };
  }

  private async handleBotnetRequest(request: BotnetRequest): Promise<void> {
    if (!this.nats) return;

    console.log(`[Daemon] Relaying botnet command: ${request.commandType}`);

    try {
      // Build the botnet command
      const botnetCommand = {
        type: request.commandType,
        ...request.params,
      };

      // Determine target topic
      const targetTopic =
        request.targetHosts === 'all'
          ? Topics.botnetCommandAll()
          : Topics.botnetCommandHost(request.targetHosts[0]);

      // Use requestMany to collect responses from botnet hosts
      const responses = await this.nats.requestMany<any, any>(
        targetTopic,
        botnetCommand,
        { timeout: 5000 }
      );

      // Publish aggregated response
      for (let i = 0; i < responses.length; i++) {
        const response: BotnetResponse = {
          requestId: request.requestId,
          hostId: responses[i].hostId || i,
          success: responses[i].success !== false,
          data: responses[i],
          timestamp: new Date().toISOString(),
        };

        await this.nats.publish(Topics.botnetResponse(request.requestId), response);
      }

      // Publish summary
      const summary: BotnetStatusSummary = {
        activeHosts: responses.length,
        totalSessions: responses.reduce((sum, r) => sum + (r.sessionCount || 0), 0),
        activeSessions: responses.reduce((sum, r) => sum + (r.activeSessions || 0), 0),
        autonomousBatches: responses.reduce(
          (sum, r) => sum + (r.autonomousBatches || 0),
          0
        ),
        lastHeartbeat: new Date().toISOString(),
      };

      await this.nats.publish(Topics.botnetStatus(), summary);
    } catch (error) {
      console.error(`[Daemon] Botnet request ${request.requestId} failed:`, error);

      const errorResponse: BotnetResponse = {
        requestId: request.requestId,
        hostId: -1,
        success: false,
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      };

      await this.nats.publish(Topics.botnetResponse(request.requestId), errorResponse);
    }
  }

  private async publishStatus(): Promise<void> {
    if (!this.nats) return;

    const worktreeStatus = this.sessionManager.getStatus();
    const status: InvestigationStatus = {
      activeInvestigations: this.investigationRunner.getActiveCount() + this.codingRunner.getActiveCount(),
      availableWorktrees: worktreeStatus.available,
      totalWorktrees: worktreeStatus.total,
      queuedRequests: 0, // TODO: implement queue
      uptime: Math.floor((Date.now() - this.startTime.getTime()) / 1000),
      timestamp: new Date().toISOString(),
    };

    await this.nats.publish(Topics.investigationStatus(), status);
  }

  // ==========================================================================
  // Session Lookup/Update Methods (for Slack bot queries)
  // ==========================================================================

  private async shutdown(): Promise<void> {
    console.log('\n[Daemon] Shutting down...');

    // Stop heartbeat
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }

    // Session state is persisted in worktree .agent0.json files - no need to save
    await this.investigationRunner.shutdown();
    await this.codingRunner.shutdown();
    await this.sessionManager.shutdown();

    if (this.scheduler) {
      this.scheduler.stop();
    }

    if (this.pollWatcher) {
      this.pollWatcher.stop();
    }

    if (this.coordinator) {
      await this.coordinator.shutdown();
    }

    if (this.nats) {
      await this.nats.disconnect();
    }

    console.log('[Daemon] Shutdown complete');
    process.exit(0);
  }

  // ==========================================================================
  // Code Change Methods
  // ==========================================================================

  /**
   * Handle a code change request
   */
  private async handleCodeChangeRequest(request: CodeChangeRequest): Promise<void> {
    if (!this.coordinator) {
      console.error('[Daemon] Code change coordinator not initialized');
      return;
    }

    try {
      const session = await this.coordinator.handleCodeChangeRequest(request);

      // Spawn Claude to create the implementation plan
      await this.spawnPlanningSession(session);
    } catch (error) {
      console.error(`[Daemon] Code change request ${request.id} failed:`, error);
    }
  }

  /**
   * Spawn Claude to create an implementation plan
   */
  private async spawnPlanningSession(session: CoordinatorSession): Promise<void> {
    try {
      // Ensure repos are on default branch (planning runs at /repos level like investigations)
      await this.sessionManager.ensureReposOnDefaultBranch();

      // Planning sessions run like investigations - no actual git worktree needed
      const worktree = await this.sessionManager.acquireForInvestigation(session.id);

      // Try to fetch ticket context if a ticket is referenced in the prompt
      const ticketContext = await this.fetchTicketContext(session.prompt);

      const prompt = this.buildPlanningPrompt(session, ticketContext);

      await this.investigationRunner.startSession({
        sessionId: session.id,
        worktreePath: worktree.path,
        prompt,
        app: 'live-api',
        mode: 'investigation',
      }, async (chunk: StreamChunk) => {
        if (chunk.type === 'complete') {
          const planText = this.extractPlanText(chunk.content);
          await this.coordinator?.completePlanning(session.id, {
            text: planText,
            title: session.ticket?.title || 'Implementation Plan',
          });
        }
      });
    } catch (error) {
      console.error(`[Daemon] Planning session for ${session.id} failed:`, error);
    }
  }

  /**
   * Spawn a CLI agent to implement code changes for a specific repo
   * Supports multi-model parallel execution by accepting an optional provider parameter
   */
  private async spawnChildAgent(params: {
    session: CoordinatorSession;
    repo: AppContext;
    worktreePath: string;
    provider?: CLIProvider;
    codingSessionId?: string;
  }): Promise<string> {
    const { session, repo, worktreePath, provider, codingSessionId } = params;
    // CLI session ID must be a valid UUID (Claude CLI requires this for --session-id)
    // The codingSessionId (e.g., "coding-7feed66d") is our metadata/routing ID, NOT the CLI session ID
    const agentId = uuidv4();

    const prompt = this.buildChildAgentPrompt(session, repo);

    let chunkIndex = 0;
    let accumulatedContent = '';  // Accumulate all text for PR URL extraction

    // Create coordinator context for log organization
    const coordinatorContext = {
      coordinatorId: session.id,
      investigationId: session.investigationId,
      repo,
      agentId,
      provider,  // Include provider for logging
    };

    // Use specified provider or default coding runner
    const runner = provider ? createRunner(provider, { model: this.config.claudeModel }) : this.codingRunner;
    // New runners (multi-model) need an error handler to prevent unhandled 'error' events from crashing the daemon
    if (provider) {
      runner.on('error', (sessionId: string, error: Error) => {
        console.error(`[Daemon] ${runner.provider}Runner error for ${sessionId}:`, error.message);
      });
    }
    console.log(`[Daemon] Spawning child agent for ${repo} with provider: ${provider || runner.provider}`);

    // Fire and forget - don't await. The callback handles completion asynchronously.
    // This allows all agents to spawn concurrently in multi-model mode.
    runner.startSession({
      sessionId: agentId,
      worktreePath,
      prompt,
      app: repo,
      mode: 'coding',
      sessionContext: coordinatorContext,
    }, async (chunk: StreamChunk) => {
        // Publish text chunks to NATS for Slack bot to post to #agent0-coding
        // Note: 'status' chunks contain internal metadata (like session_id) - don't post to Slack
        if (chunk.type === 'text') {
          accumulatedContent += chunk.content + '\n';  // Accumulate for PR URL extraction
          const responseChunk: ChildAgentResponseChunk = {
            sessionId: codingSessionId,
            coordinatorId: session.id,
            investigationId: session.investigationId,
            provider: provider || runner.provider,
            repo,
            botId: session.botId,
            chunk: chunk.content,
            chunkType: chunk.type,
            chunkIndex: chunkIndex++,
            isComplete: false,
            timestamp: new Date().toISOString(),
            // Include ticket info for first message display
            ticketIdentifier: session.ticket?.identifier,
            ticketTitle: session.ticket?.title,
            ticketUrl: session.ticket?.url,
          };
          await this.nats?.publish(
            Topics.codeChangeChildAgentResponse(session.id, repo),
            responseChunk
          );
        }

        if (chunk.type === 'complete') {
          // Extract PR URL from accumulated content (Codex sends empty completion, Claude may have content)
          const prUrl = this.extractPrUrl(accumulatedContent) || this.extractPrUrl(chunk.content);
          console.log(`[Daemon] Child agent complete: accumulatedLength=${accumulatedContent.length}, prUrl=${prUrl}`);

          // Send completion signal (content already sent as text chunks)
          const completeChunk: ChildAgentResponseChunk = {
            sessionId: codingSessionId,
            coordinatorId: session.id,
            investigationId: session.investigationId,
            provider: provider || runner.provider,
            repo,
            botId: session.botId,
            chunk: '',  // Content already sent as text chunks - don't duplicate
            chunkType: 'text',  // Empty chunk won't be posted (Slack checks trim())
            chunkIndex: chunkIndex++,
            isComplete: true,
            timestamp: new Date().toISOString(),
            ticketIdentifier: session.ticket?.identifier,
            ticketTitle: session.ticket?.title,
            ticketUrl: session.ticket?.url,
            prUrl,  // Include extracted PR URL for posting to original thread
          };
          await this.nats?.publish(
            Topics.codeChangeChildAgentResponse(session.id, repo),
            completeChunk
          );
          // Consider it a failure if no PR was created - the agent didn't complete the task
          const success = !!prUrl;
          const errorMsg = prUrl ? undefined : 'No PR created - agent may have been blocked or failed silently';
          await this.coordinator?.handleChildAgentComplete({
            sessionId: session.id,
            repo,
            success,
            prUrl,
            error: errorMsg,
            provider,
          });
          // Check if this completes a replay session
          await this.checkReplayCompletion(session.id, prUrl);
        } else if (chunk.type === 'error') {
          // Send error chunk
          const errorChunk: ChildAgentResponseChunk = {
            sessionId: codingSessionId,
            coordinatorId: session.id,
            investigationId: session.investigationId,
            provider: provider || runner.provider,
            repo,
            botId: session.botId,
            chunk: chunk.content,
            chunkType: 'error',
            chunkIndex: chunkIndex++,
            isComplete: true,
            timestamp: new Date().toISOString(),
            ticketIdentifier: session.ticket?.identifier,
            ticketTitle: session.ticket?.title,
            ticketUrl: session.ticket?.url,
          };
          await this.nats?.publish(
            Topics.codeChangeChildAgentResponse(session.id, repo),
            errorChunk
          );

          await this.coordinator?.handleChildAgentComplete({
            sessionId: session.id,
            repo,
            success: false,
            error: chunk.content,
            provider,
          });
          // Check if this completes a replay session
          await this.checkReplayCompletion(session.id);
        }
      });

    // Update metadata with the providerSessionId (CLI session UUID) so followups work after restart
    // Also store the codingSessionId for routing/tracking
    try {
      await updateSessionMetadata(worktreePath, { providerSessionId: agentId } as any);
      console.log(`[Daemon] Saved providerSessionId ${agentId} to ${worktreePath}/.agent0.json (codingSessionId: ${codingSessionId || 'none'})`);
    } catch (error) {
      console.error(`[Daemon] Failed to save providerSessionId to metadata:`, error);
    }

    // Return the CLI session UUID - this becomes childAgent.agentId for --resume follow-ups
    return agentId;
  }

  /**
   * Extract ticket identifier and fetch context from Linear
   */
  private async fetchTicketContext(prompt: string): Promise<LinearTicket | null> {
    // Match ticket patterns like "IRB-123", "LBB-456", etc.
    const ticketMatch = prompt.match(/\b([A-Z]{2,5})-(\d+)\b/);
    if (!ticketMatch) {
      return null;
    }

    const identifier = ticketMatch[0];
    console.log(`[Daemon] Found ticket reference: ${identifier}, fetching context from Linear`);

    try {
      const linear = getLinearClient();
      const ticket = await linear.getTicket(identifier);
      if (ticket) {
        console.log(`[Daemon] Fetched ticket context: ${ticket.title}`);
        return ticket;
      }
      console.log(`[Daemon] Ticket ${identifier} not found in Linear`);
      return null;
    } catch (error) {
      console.warn(`[Daemon] Failed to fetch ticket ${identifier}:`, error);
      return null;
    }
  }

  /**
   * Read the investigation result from the Claude CLI log file on disk.
   * Used as a fallback when the Slack bot doesn't pass investigationResult in metadata.
   */
  private readInvestigationResultFromLog(sessionId: string): string | undefined {
    const logsDir = process.env.LOGS_DIR || '/app/logs';
    const logFile = path.join(logsDir, `${sessionId}.jsonl`);
    try {
      if (!fs.existsSync(logFile)) return undefined;
      const lines = fs.readFileSync(logFile, 'utf-8').split('\n');
      // Find the FIRST result entry (the investigation phase, not the plan phase)
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry.type === 'result' && entry.result) {
            return entry.result;
          }
        } catch {
          // skip non-JSON lines (e.g. resume markers)
        }
      }
    } catch (err) {
      console.warn(`[Daemon] Failed to read investigation log ${logFile}:`, err);
    }
    return undefined;
  }

  /**
   * Extract Linear ticket identifiers from the investigation output.
   * Reuses the same regex as extractTicketAndPlan so ticket detection is consistent.
   */
  private extractExistingTicketsFromInvestigation(investigationResult?: string): string[] {
    if (!investigationResult) return [];
    const ticketPattern = /\b([A-Z]{2,5})-(\d+)\b/g;
    const tickets = [...new Set(
      Array.from(investigationResult.matchAll(ticketPattern), m => m[0])
    )];
    if (tickets.length > 0) {
      console.log(`[Daemon] Found ${tickets.length} existing ticket(s) from investigation: ${tickets.join(', ')}`);
    }
    return tickets;
  }

  /**
   * Extract plan PR URL from the investigation output.
   */
  private extractExistingPlanPrFromInvestigation(investigationResult?: string): string | null {
    if (!investigationResult) return null;
    const planPrPattern = /https:\/\/github\.com\/fanatics-live\/plans\/pull\/\d+/i;
    const match = investigationResult.match(planPrPattern);
    if (match) {
      console.log(`[Daemon] Found existing plan PR from investigation: ${match[0]}`);
    }
    return match ? match[0] : null;
  }

  /**
   * Validate a ticket identifier against the Linear API.
   * Returns the LinearTicket if it exists, null otherwise.
   */
  async validateTicketWithLinear(identifier: string): Promise<LinearTicket | null> {
    try {
      const linear = getLinearClient();
      const ticket = await linear.findTicketByIdentifier(identifier);
      if (ticket) {
        console.log(`[Daemon] Validated ticket ${identifier}: "${ticket.title}" (${ticket.state.name})`);
        return ticket;
      }
      console.warn(`[Daemon] Ticket ${identifier} not found in Linear`);
      return null;
    } catch (error) {
      console.warn(`[Daemon] Failed to validate ticket ${identifier}:`, error);
      return null;
    }
  }

  /**
   * Build the prompt for Claude to create an implementation plan
   */
  private buildPlanningPrompt(session: CoordinatorSession, ticketContext?: LinearTicket | null): string {
    const investigationSection = session.investigationContext
      ? `## Prior Investigation Findings
${session.investigationContext}

`
      : '';

    // Build ticket context section if we have ticket data from Linear
    const ticketSection = ticketContext
      ? `## Linear Ticket: ${ticketContext.identifier}
**Title:** ${ticketContext.title}
**Status:** ${ticketContext.state?.name || 'Unknown'}
**URL:** ${ticketContext.url}
${ticketContext.description ? `\n**Description:**\n${ticketContext.description}\n` : ''}
`
      : '';

    return `You are creating an implementation plan for a code change request.

## Request
${session.prompt}

${ticketSection}${investigationSection}## Instructions

Create a clear implementation plan in markdown format. Include:
- Problem summary
- Files to modify
- Step-by-step implementation approach
- How to test the changes

If the request is unclear, ask clarifying questions instead of guessing.

Your plan will be passed directly to a coding agent who will implement it.`;
  }

  /**
   * Build the prompt for Claude to implement code changes
   */
  private buildChildAgentPrompt(session: CoordinatorSession, repo: AppContext): string {
    const planSection = session.plan?.filePath
      ? `## Implementation Plan
Read the full implementation plan at: ${session.plan.filePath}

Summary: ${session.plan.summary}`
      : `## Task
${session.plan?.summary || session.prompt}`;

    const ticketSection = session.ticket
      ? `\n## Ticket\n${session.ticket.identifier}: ${session.ticket.title}\nURL: ${session.ticket.url}`
      : '';

    return `You are implementing code changes for the ${repo} repository.
${ticketSection}

${planSection}

## Instructions
**CRITICAL: Your working directory is an isolated git worktree. ALL file edits MUST be made in your current working directory (use relative paths). NEVER edit files under /repos/${repo}/ or any other absolute path outside your worktree — those are shared and will corrupt other sessions.**

1. Read the full implementation plan if a file path is provided above
2. Implement the required changes following the plan steps
3. Run tests to verify your changes work
4. Create a git branch named after the ticket (e.g., ${session.ticket?.identifier?.toLowerCase() || 'feature'}/description)
5. Commit your changes with a descriptive message
6. Create a pull request

After creating the PR, output the PR URL on its own line like:
PR: https://github.com/...

If you encounter errors, explain what went wrong.`;
  }

  /**
   * Extract plan text from Claude's output
   * Just returns the raw markdown - no parsing needed
   */
  private extractPlanText(output: string): string {
    return output.trim();
  }

  /**
   * Extract PR URL from Claude's output.
   * Delegates to the shared pr-extractor utility which supports GitHub and Bitbucket.
   */
  private extractPrUrl(output: string): string | undefined {
    return extractPrUrlUtil(output);
  }

  /**
   * Publish code change status update via NATS
   */
  private async publishCodeChangeStatus(update: CoordinatorStatusUpdate): Promise<void> {
    if (!this.nats) {
      console.log(`[Daemon] Cannot publish status update - NATS not connected`);
      return;
    }

    const topic = Topics.codeChangeCoordinatorStatus(update.coordinatorId);
    console.log(`[Daemon] Publishing status update: ${update.coordinatorId} -> ${update.status} to ${topic}`);
    await this.nats.publish(topic, update);
  }

  /**
   * Handle a replay request - re-run a previous session
   */
  private async handleReplayRequest(request: ReplayRequest): Promise<void> {
    if (!this.nats || !this.coordinator) {
      console.error('[Daemon] Cannot handle replay - NATS or coordinator not available');
      const response: ReplayResponse = {
        replayId: request.replayId,
        sessionId: request.sessionId,
        status: 'failed',
        error: 'Daemon not ready',
        timestamp: new Date().toISOString(),
      };
      await this.nats?.publish(Topics.replayResponse(request.replayId), response);
      return;
    }

    // Find the original session (supports prefix matching)
    const originalSession = this.coordinator.findSessionByPrefix(request.sessionId);
    if (!originalSession) {
      console.error(`[Daemon] Session ${request.sessionId} not found for replay`);
      const response: ReplayResponse = {
        replayId: request.replayId,
        sessionId: request.sessionId,
        status: 'failed',
        error: `Session ${request.sessionId} not found`,
        timestamp: new Date().toISOString(),
      };
      await this.nats.publish(Topics.replayResponse(request.replayId), response);
      return;
    }

    console.log(`[Daemon] Starting replay of session ${originalSession.id}`);

    // Create a NEW session for the replay (clone with new ID)
    const replaySessionId = `replay-${request.replayId}`;
    const replaySession: CoordinatorSession = {
      ...originalSession,
      id: replaySessionId,
      status: 'executing',  // Start directly in executing state
      childAgents: [],  // Fresh child agents list
      createdAt: new Date().toISOString(),
      approvedAt: new Date().toISOString(),  // Already approved for replay
      // Keep original context
      prompt: originalSession.prompt,
      pendingPlan: originalSession.pendingPlan,
    };

    // Register the replay session
    this.coordinator.createReplaySession(replaySession);

    // Track for completion callback
    this.replaySessionMap.set(replaySessionId, request.replayId);

    // Send started response
    const startedResponse: ReplayResponse = {
      replayId: request.replayId,
      sessionId: replaySessionId,
      status: 'started',
      message: `Replaying session ${originalSession.id.substring(0, 8)} with ${originalSession.childAgents.length} child agent(s)`,
      timestamp: new Date().toISOString(),
    };
    await this.nats.publish(Topics.replayResponse(request.replayId), startedResponse);

    // Spawn child agents for the replay
    for (const child of originalSession.childAgents) {
      try {
        // Acquire worktree for this replay agent
        const worktreeId = `replay-${request.replayId}-${child.repo}`;
        const worktree = await this.sessionManager.acquire(worktreeId);

        // Add child agent info to replay session
        // With --session-id approach, agentId will BE the session ID (set when spawned)
        const childInfo: ChildAgentInfo = {
          repo: child.repo,
          agentId: '', // Will be set when spawned - UUID passed to --session-id
          threadTs: '', // No Slack thread for replay
          worktreePath: worktree.path,
          branchName: worktree.branch,
          status: 'pending',
        };
        replaySession.childAgents.push(childInfo);
        this.coordinator.updateSession(replaySessionId, { childAgents: replaySession.childAgents });

        // Spawn the child agent
        await this.spawnChildAgent({ session: replaySession, repo: child.repo, worktreePath: worktree.path });
      } catch (error) {
        console.error(`[Daemon] Failed to spawn replay agent for ${child.repo}:`, error);
        const errorResponse: ReplayResponse = {
          replayId: request.replayId,
          sessionId: replaySessionId,
          status: 'failed',
          error: `Failed to spawn agent for ${child.repo}: ${error}`,
          timestamp: new Date().toISOString(),
        };
        await this.nats.publish(Topics.replayResponse(request.replayId), errorResponse);
        return;
      }
    }

    console.log(`[Daemon] Replay started: ${originalSession.childAgents.length} agent(s) spawned`);
  }

  /**
   * Handle a follow-up message in a child agent thread (legacy flow)
   * Resumes the Claude session with the user's additional instructions
   */
  private async handleChildAgentFollowup(params: {
    sessionId: string;
    repo: string;
    text: string;
    userId: string;
  }): Promise<void> {
    const { sessionId, repo, text, userId } = params;
    if (!this.coordinator) {
      console.error('[Daemon] Cannot handle follow-up - coordinator not initialized');
      return;
    }

    // Find the session from coordinator state
    let session = this.coordinator.getSession(sessionId);
    if (!session) {
      console.log(`[Daemon] Session ${sessionId} not found for follow-up, trying prefix match`);
      session = this.coordinator.findSessionByPrefix(sessionId);
    }

    // Find the child agent for this repo
    let childAgent = session?.childAgents.find((c) => c.repo === repo);

    // Fallback: if coordinator state is missing (e.g., after daemon restart before state persistence fix),
    // try to recover from session lookup (reads .agent0.json metadata files)
    if (!childAgent) {
      console.log(`[Daemon] No coordinator state for ${sessionId}, trying session lookup`);
      const lookupResult = await findSession(sessionId);
      if (lookupResult && (lookupResult.metadata.type === 'coding' || lookupResult.metadata.type === 'coordinator')) {
        const metadata = lookupResult.metadata as any;
        console.log(`[Daemon] Recovered from .agent0.json: ${lookupResult.worktreePath}`);
        childAgent = {
          repo: metadata.repo || repo as any,
          agentId: metadata.agentId || `agent-${sessionId.substring(0, 8)}`,
          worktreePath: lookupResult.worktreePath,
          branchName: metadata.branch || 'unknown',
          threadTs: metadata.slackThreadTs || '',
          status: metadata.status || 'running',
          prUrl: metadata.prUrl,
        };
        if (!session) {
          session = {
            id: sessionId,
            botId: metadata.botId,  // May be undefined - Slack filter accepts undefined
            status: 'executing',
            slackUserId: userId,
            slackUserName: 'recovered',
            slackChannel: '',
            slackThreadTs: '',
            childAgents: [childAgent],
            createdAt: metadata.createdAt || new Date().toISOString(),
          } as any;
        }
      }
    }

    // Second fallback: try worktree manager which scans directory names
    if (!childAgent) {
      console.log(`[Daemon] Session lookup failed, trying worktree manager recovery`);
      const worktree = getMultiRepoWorktreeManager().findWorktreeByCoordinatorPrefix(sessionId, repo as any);
      if (worktree && worktree.providerSessionId) {
        console.log(`[Daemon] Recovered worktree for follow-up: ${worktree.path} (session: ${worktree.sessionId})`);
        childAgent = {
          repo: repo as any,
          agentId: worktree.providerSessionId || worktree.sessionId,
          worktreePath: worktree.path,
          branchName: worktree.branch,
          threadTs: '',
          status: 'running',
        };
        if (!session) {
          session = {
            id: sessionId,
            botId: undefined,  // Undefined allows Slack filter to pass the response
            status: 'executing',
            slackUserId: userId,
            slackUserName: 'recovered',
            slackChannel: '',
            slackThreadTs: '',
            childAgents: [childAgent],
            createdAt: new Date().toISOString(),
          } as any;
        }
      }
    }

    if (!childAgent || !session) {
      console.error(`[Daemon] No child agent found for repo ${repo} in session ${sessionId}`);
      return;
    }

    // Look up the coding session's provider from metadata to use the correct runner
    // The provider is stored in the .agent0.json file when the session was created
    let provider: CLIProvider | undefined;
    const codingWorktree = getMultiRepoWorktreeManager().findWorktreeByCoordinatorPrefix(sessionId, repo as any);
    if (codingWorktree?.provider) {
      provider = codingWorktree.provider;
    }

    // With --session-id approach, agentId IS the session ID we can resume with directly
    // (we pass it to Claude via --session-id when starting the child agent)
    console.log(`[Daemon] Resuming child agent for follow-up: ${repo} (session: ${childAgent.agentId}, worktreePath: ${childAgent.worktreePath}, provider: ${provider || 'default'})`);

    // Use the correct runner based on the session's provider
    const runner = provider ? createRunner(provider, { model: this.config.claudeModel }) : this.codingRunner;

    // Resume the CLI session with the follow-up message
    // sendFollowup handles sessions not in memory (e.g., after daemon restart)
    try {
      await runner.resumeSession({
        sessionId: childAgent.agentId,
        prompt: text,
        worktreePathOverride: childAgent.worktreePath,
      }, async (chunk) => {
          console.log(`[Daemon DEBUG] Followup chunk: type=${chunk.type}, contentLength=${chunk.content?.length || 0}, content=${chunk.content?.substring(0, 100)}...`);

          // Publish chunks back to slack-bot for posting to the thread
          // Note: 'status' chunks contain internal metadata (like session_id) - don't post to Slack
          if (chunk.type === 'text') {
            await this.nats?.publish(
              Topics.codeChangeChildAgentResponse(session.id, repo),
              {
                coordinatorId: session.id,
                investigationId: session.investigationId,
                repo,
                botId: session.botId,
                chunk: chunk.content,
                chunkType: chunk.type,
                chunkIndex: 0,
                isComplete: false,
                timestamp: new Date().toISOString(),
              }
            );
          }

          if (chunk.type === 'complete') {
            // Extract PR URL if Claude created/updated one
            const prUrl = this.extractPrUrl(chunk.content);
            console.log(`[Daemon DEBUG] Complete chunk: contentLength=${chunk.content?.length || 0}, prUrl=${prUrl}`);

            // Don't include chunk.content here - it was already sent as a text chunk
            // Only send the completion signal with extracted prUrl
            await this.nats?.publish(
              Topics.codeChangeChildAgentResponse(session.id, repo),
              {
                coordinatorId: session.id,
                investigationId: session.investigationId,
                repo,
                botId: session.botId,
                chunk: '',  // Content already sent as text chunks
                chunkType: 'text',  // Empty chunk won't be posted (Slack checks trim())
                chunkIndex: 0,
                isComplete: true,
                prUrl,
                timestamp: new Date().toISOString(),
              }
            );
          }
        }
      );
    } catch (error) {
      console.error(`[Daemon] Failed to resume child agent:`, error);
    }
  }

  /**
   * Unified follow-up handler for both investigations and child agents (coding sessions)
   *
   * Looks up session metadata by sessionId to determine:
   * - For investigations: uses the investigationId as the CLI session ID
   * - For coding sessions: reads providerSessionId (CLI UUID) and provider from metadata
   *
   * Response chunks are published to the appropriate topic:
   * - Investigations: agent0.session.{sessionId}.response (unified topic)
   * - Coding sessions: agent0.codechange.{parentSessionId}.{repo}.response (existing topic
   *   so Slack bot's wildcard subscription still works)
   */
  private async handleUnifiedFollowup(params: {
    sessionId: string;
    text: string;
    userId: string;
    repo?: string;
    roles?: string[];
  }): Promise<void> {
    const { sessionId, text, userId, repo } = params;
    const sessionLookup = await findSession(sessionId);
    if (!sessionLookup) {
      console.error(`[Daemon] Session ${sessionId} not found for follow-up`);
      return;
    }

    const metadata = sessionLookup.metadata;
    const worktreePath = sessionLookup.worktreePath;
    const isCodingSession = metadata.type === 'coding';

    // For coding sessions, read providerSessionId and provider from metadata
    let cliSessionId = sessionId;
    let runner: ICLIRunner = this.investigationRunner;
    if (isCodingSession) {
      const codingMeta = metadata as CodingSessionMetadata;
      cliSessionId = codingMeta.providerSessionId || sessionId;
      // Use the correct runner based on provider
      if (codingMeta.provider) {
        runner = createRunner(codingMeta.provider, { model: this.config.claudeModel });
        runner.on('error', (sid: string, error: Error) => {
          console.error(`[Daemon] ${runner.provider}Runner error for ${sid}:`, error.message);
        });
      } else {
        runner = this.codingRunner;
      }
    }

    // Prepend memory search preamble to investigation followups
    const followupText = isCodingSession ? text : buildFollowupPreamble() + text;

    console.log(`[Daemon] Unified follow-up for session ${sessionId} (cli=${cliSessionId}, worktree: ${worktreePath || 'default'}, runner: ${runner.provider})`);

    try {
      await runner.resumeSession({
        sessionId: cliSessionId,
        prompt: followupText,
        worktreePathOverride: worktreePath,
        userRoles: params.roles,
      }, async (chunk) => {
          if (isCodingSession) {
            const codingMeta = metadata as CodingSessionMetadata;
            // Publish to existing codeChangeChildAgentResponse topic
            // so Slack bot's wildcard subscription picks it up
            await this.nats?.publish(
              Topics.codeChangeChildAgentResponse(codingMeta.parentSessionId, codingMeta.repo),
              {
                sessionId,
                coordinatorId: codingMeta.parentSessionId,
                provider: codingMeta.provider,
                repo: codingMeta.repo,
                botId: codingMeta.botId || '',
                chunk: chunk.content,
                chunkType: chunk.type,
                chunkIndex: 0,
                isComplete: chunk.type === 'complete',
                timestamp: new Date().toISOString(),
              }
            );
          } else {
            // Investigation response — publish to unified session response topic
            await this.nats?.publish(
              Topics.sessionResponse(sessionId),
              {
                sessionId,
                repo,
                chunk: chunk.content,
                chunkType: chunk.type,
                isComplete: chunk.type === 'complete',
                timestamp: new Date().toISOString(),
              }
            );
          }
        }
      );
    } catch (error) {
      console.error(`[Daemon] Failed to handle unified follow-up:`, error);
    }
  }

  /**
   * Called when a child agent completes - checks if this is a replay session
   * and publishes completion response if so
   */
  private async checkReplayCompletion(sessionId: string, prUrl?: string): Promise<void> {
    const replayId = this.replaySessionMap.get(sessionId);
    if (!replayId) return; // Not a replay session

    // Check if all child agents are done
    const session = this.coordinator?.getSession(sessionId);
    if (!session) return;

    const allDone = session.childAgents.every(
      (child) => child.status === 'completed' || child.status === 'failed'
    );

    if (allDone) {
      const anyFailed = session.childAgents.some((child) => child.status === 'failed');
      const response: ReplayResponse = {
        replayId,
        sessionId,
        status: anyFailed ? 'failed' : 'completed',
        prUrl: prUrl || session.childAgents.find((c) => c.prUrl)?.prUrl,
        message: anyFailed
          ? 'Some agents failed'
          : `Replay completed. ${session.childAgents.length} agent(s) finished.`,
        timestamp: new Date().toISOString(),
      };
      await this.nats?.publish(Topics.replayResponse(replayId), response);
      this.replaySessionMap.delete(sessionId);
    }
  }

  private async handleSetFigmaToken(payload: string, userId: string): Promise<void> {
    try {
      const { key, entry } = decodeFigmaTokenPayload(payload);

      writeFigmaTokenToCredentials(key, entry);
      generateMcpRuntimeConfig();

      const awsSecretId = process.env.FIGMA_OAUTH_AWS_SECRET_ID;
      if (awsSecretId) {
        await storeFigmaTokenInAWS(
          awsSecretId,
          key,
          entry,
          process.env.AWS_REGION || 'us-east-1'
        );
        console.log(`[Daemon] Figma token stored in AWS SM by user ${userId}`);
      }

      console.log(`[Daemon] Figma token written to .credentials.json by user ${userId}`);
    } catch (error) {
      console.error(`[Daemon] Failed to set Figma token: ${error}`);
    }
  }
}

// Validate required environment variables are set (fail fast if docker-start.sh wasn't run)
function validateRequiredEnvVars(): void {
  // Note: Claude auth (ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN) validated separately
  const required = [
    'LINEAR_API_KEY',
    // Datadog
    'DATADOG_API_KEY',
    'DATADOG_APP_KEY',
    // ejson keys for repo secrets
    'LIVE_API_EJSON_KEY',
    'LIVE_API_EJSON_PUBKEY',
    'LIVE_WEB_EJSON_KEY',
    'LIVE_WEB_EJSON_PUBKEY',
    'BACK_OFFICE_GO_EJSON_KEY',
    'BACK_OFFICE_GO_EJSON_PUBKEY',
  ];

  // GitHub auth: either static token OR App credentials
  const hasGitHubToken = !!process.env.GITHUB_TOKEN;
  const hasGitHubApp = !!(
    process.env.GITHUB_APP_ID &&
    process.env.GITHUB_APP_PRIVATE_KEY &&
    process.env.GITHUB_APP_INSTALLATION_ID
  );
  if (!hasGitHubToken && !hasGitHubApp) {
    console.error('Missing GitHub credentials: set either GITHUB_TOKEN or all of GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_INSTALLATION_ID');
    process.exit(1);
  }

  // Repo ejson keys and DB passwords — only needed for specific repo operations
  const optional = [
    'COLLECT_WEB_EJSON_KEY',
    'COLLECT_WEB_EJSON_PUBKEY',
    'DEV_LIVE_DB_PASSWORD',
    'PROD_LIVE_DB_PASSWORD',
    'DEV_PWCC_PASSWORD',
    'PROD_PWCC_PASSWORD',
    'DEV_PRODUCT_SYNC_DB_PASSWORD',
    'PROD_PRODUCT_SYNC_DB_PASSWORD',
  ];

  const missing = required.filter(key => !process.env[key]);
  if (missing.length > 0) {
    console.error('\n' + '='.repeat(70));
    console.error('ERROR: Required environment variables are not set!');
    console.error('='.repeat(70));
    console.error('\nMissing:', missing.join(', '));
    console.error('\nDid you forget to run: ./scripts/docker-start.sh');
    console.error('(This script decrypts secrets and sets up env vars)\n');
    console.error('='.repeat(70) + '\n');
    process.exit(1);
  }

  const missingOptional = optional.filter(key => !process.env[key]);
  if (missingOptional.length > 0) {
    console.warn(`[Startup] Warning: Optional env vars not set: ${missingOptional.join(', ')}`);
    console.warn('[Startup] Code changes / DB queries for repos with missing credentials will fail.');
  }

  // Validate Claude auth separately (with detailed error messages)
  validateClaudeAuth();
}

// Main entry point
async function main(): Promise<void> {
  // Fail fast if secrets aren't loaded
  validateRequiredEnvVars();

  // Load secrets from ejson/AWS Secrets Manager
  await initSecrets({
    awsSecretId: process.env.AWS_SECRET_ID, // Optional: 'agent0/production'
    awsRegion: process.env.AWS_REGION,
    ejsonFiles: [
      'secrets.local.ejson', // Local secrets (database passwords)
      'secrets.ejson',       // Shared secrets
      '../live-api/secrets.local.ejson', // From linked live-api
    ],
  });

  // Initialize GitHub App token manager for auto-refreshing tokens.
  // If App credentials are set, this generates a token and keeps
  // process.env.GITHUB_TOKEN / GH_TOKEN in sync as tokens rotate.
  const tokenManager = await createTokenManagerFromEnv();
  if (tokenManager) {
    console.log('[Daemon] GitHub App token manager started (auto-refresh enabled)');
  }

  const daemon = new InvestigationDaemon({
    natsUrl: process.env.NATS_URL,
    natsCredentials: process.env.NATS_CREDENTIALS,
    mainRepoPath: process.env.MAIN_REPO_PATH,
    worktreeBasePath: process.env.WORKTREE_BASE_PATH,
    maxWorktrees: process.env.MAX_WORKTREES
      ? parseInt(process.env.MAX_WORKTREES)
      : undefined,
    claudeModel: process.env.CLAUDE_MODEL,
    mcpConfigPath: process.env.MCP_CONFIG_PATH,
    // Code change coordinator config
    codingChannelId: process.env.CODING_CHANNEL_ID,
    linearMockMode: process.env.LINEAR_MOCK_MODE === 'true',
  });

  await daemon.start();
}

// Only run main() when this file is executed directly, not when imported (e.g., in tests)
// Check for VITEST env var or if file is being imported
if (!process.env.VITEST) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}

export { InvestigationDaemon };
