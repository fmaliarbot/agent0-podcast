/**
 * Memory Service - Standalone Entry Point
 *
 * Handles memory ingestion and search as a separate service.
 * Communicates with Slack bot and Daemon via NATS.
 */

import 'dotenv/config';
import { createTokenManagerFromEnv } from '../lib/github-app-token';
import { NATSClient, createNATSClient, Topics } from '../nats';
import type {
  MemoryChannelMessage,
  MemoryInvestigationComplete,
  MemorySearchRequest,
  MemorySearchResponse,
  MemoryDaemonSearchRequest,
  MemoryDaemonSearchResponse,
  MemoryReadRawRequest,
  MemoryReadRawResponse,
  MemoryClassifyRequest,
  MemoryClassifyResponse,
  MemorySyncDirectivesRequest,
  MemorySyncDirectivesResponse,
  MemoryRefreshRequest,
  MemoryRefreshResponse,
  MemorySynthesisRequest,
  MemorySynthesisResponse,
  MemoryLessonsRequest,
  MemoryLessonsResponse,
  MemoryLessonSaveRequest,
  MemoryLessonSaveResponse,
} from '../nats/types';
import { SecurityGuard, getSecurityGuard } from '../guard/security';
import {
  StreamingIngester,
  type SlackClient,
  type CatchupResult,
} from '../memory/streaming-ingester';
import { MemoryResponder, createResponder } from '../memory/responder';
import { getMemoryConfig, matchesIncidentPattern, shouldIncludeChannel } from '../memory/types';
import { isQmdAvailable, qmdEnsureCollection, qmdRefresh } from '../memory/qmd';
import { DirectivesManager } from './directives';
import { MemoryClassifier } from './classifier';
import { SynthesisJob } from './synthesis';
import { LessonsGenerator } from './lessons';
import * as fs from 'fs';
import * as path from 'path';
import { WebClient } from '@slack/web-api';
import { getLinearClient, type LinearClient } from '../linear/client';

// =============================================================================
// Configuration
// =============================================================================

interface MemoryServiceConfig {
  natsUrl?: string;
  slackBotToken?: string;
  ollamaUrl?: string;
  guardEnabled?: boolean;
}

// =============================================================================
// Memory Service
// =============================================================================

/** How often to process dirty channels and run tick (ms) */
const TICK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

class MemoryService {
  private nats: NATSClient | null = null;
  private securityGuard: SecurityGuard;
  private ingester: StreamingIngester | null = null;
  private responder: MemoryResponder | null = null;
  private slackClient: WebClient | null = null;
  private linearClient: LinearClient | null = null;
  private directives!: DirectivesManager;
  private classifier: MemoryClassifier;
  private synthesis!: SynthesisJob;
  private lessons!: LessonsGenerator;
  private config: MemoryServiceConfig;
  private memoryConfig = getMemoryConfig();
  private startTime: Date = new Date();
  private tickInterval: NodeJS.Timeout | null = null;

  constructor(config: MemoryServiceConfig = {}) {
    this.config = config;
    this.securityGuard = getSecurityGuard({
      enabled: config.guardEnabled ?? (process.env.GUARD_ENABLED !== 'false'),
    });
    this.classifier = new MemoryClassifier();
  }

  async start(): Promise<void> {
    console.log('='.repeat(60));
    console.log('Agent0 Memory Service');
    console.log('='.repeat(60));

    // Initialize Slack client for fetching history
    const slackToken = this.config.slackBotToken || process.env.SLACK_BOT_TOKEN;
    if (slackToken) {
      this.slackClient = new WebClient(slackToken);
      console.log('[Memory] Slack client initialized');
    } else {
      console.warn('[Memory] No SLACK_BOT_TOKEN - ingestion will not work');
    }

    // Initialize Linear client for ticket status enrichment (optional)
    if (process.env.LINEAR_API_KEY) {
      try {
        this.linearClient = getLinearClient();
        console.log('[Memory] Linear client initialized');
      } catch (err) {
        console.warn('[Memory] Failed to initialize Linear client:', (err as Error).message);
      }
    } else {
      console.log('[Memory] No LINEAR_API_KEY - ticket status enrichment disabled');
    }

    // Initialize ingester (skip if ingestion is disabled — search still works)
    const ingestionEnabled = process.env.MEMORY_INGESTION_ENABLED !== 'false';
    if (!ingestionEnabled) {
      console.log('[Memory] Ingestion DISABLED (MEMORY_INGESTION_ENABLED=false)');
    }
    if (this.slackClient && ingestionEnabled) {
      // Wrap WebClient to match SlackClient interface
      const slackClientAdapter: SlackClient = {
        conversations: {
          list: async (opts) => {
            const result = await this.slackClient!.conversations.list(opts);
            return {
              ok: result.ok ?? false,
              channels: result.channels?.map((c) => ({
                id: c.id!,
                name: c.name!,
                is_member: c.is_member ?? false,
              })),
            };
          },
          history: async (opts) => {
            const result = await this.slackClient!.conversations.history(opts);
            return {
              ok: result.ok ?? false,
              messages: result.messages?.map((m) => ({
                ts: m.ts!,
                user: m.user || 'unknown',
                text: m.text || '',
                thread_ts: m.thread_ts,
                reply_count: m.reply_count,
              })),
            };
          },
          replies: async (opts) => {
            const result = await this.slackClient!.conversations.replies(opts);
            return {
              ok: result.ok ?? false,
              messages: result.messages?.map((m) => ({
                ts: m.ts!,
                user: m.user || 'unknown',
                text: m.text || '',
                thread_ts: m.thread_ts,
                reply_count: m.reply_count,
              })),
            };
          },
          info: async (opts) => {
            const result = await this.slackClient!.conversations.info(opts);
            return {
              ok: result.ok ?? false,
              channel: result.channel
                ? {
                    id: result.channel.id!,
                    name: result.channel.name || result.channel.id!,
                    is_member: result.channel.is_member ?? false,
                  }
                : undefined,
            };
          },
        },
      };

      this.ingester = new StreamingIngester({
        slackClient: slackClientAdapter,
        config: this.memoryConfig,
        linearClient: this.linearClient || undefined,
      });
      console.log('[Memory] StreamingIngester initialized');
      console.log(`[Memory] Monitoring incident patterns: ${this.memoryConfig.incidentChannelPatterns.join(', ')}`);
      const idCount = Object.keys(this.memoryConfig.includeChannelIds).length;
      if (idCount > 0) {
        console.log(`[Memory] Monitoring ${idCount} channels by ID`);
      }
    }

    // Initialize responder so search works before catchup finishes
    this.responder = createResponder({
      config: this.memoryConfig,
    });
    console.log('[Memory] Responder initialized');

    // Connect to NATS and subscribe first so querying works immediately (don't block on QMD bootstrap)
    const natsUrl =
      this.config.natsUrl || process.env.NATS_URL || 'nats://localhost:4222';
    const maxAttempts = 24;
    const retryDelayMs = 5000;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        this.nats = await createNATSClient({
          servers: natsUrl,
          name: 'memory-service',
        });
        console.log('[Memory] Connected to NATS');
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[Memory] NATS connection attempt ${attempt}/${maxAttempts} failed: ${msg}`
        );
        if (attempt === maxAttempts) {
          throw err;
        }
        console.log(`[Memory] Retrying in ${retryDelayMs / 1000}s...`);
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }

    // Initialize components that need NATS
    this.directives = new DirectivesManager(this.nats!);
    this.synthesis = new SynthesisJob(this.nats!);
    this.lessons = new LessonsGenerator(this.nats!);

    // Subscribe to memory topics (querying works now; catchup runs in background)
    await this.subscribeToTopics();

    // Bootstrap all context files to daemon in background with retry.
    // The daemon may still be starting (503), so we retry with backoff
    // and don't block the memory service from being ready for queries.
    this.bootstrapAllContextFiles().catch(err => {
      console.error('[Memory] Bootstrap context files failed:', err instanceof Error ? err.message : err);
    });

    // Start periodic tick to process dirty channels
    this.startTickInterval();

    console.log('='.repeat(60));
    console.log('[Memory] Service ready');
    console.log('='.repeat(60));

    // QMD bootstrap and guard warmup in background (search may return empty until bootstrap completes)
    this.bootstrapQmdIndexIfNeeded()
      .then(() => {
        console.log('[Memory] Warming up security guard...');
        return this.securityGuard.warmup();
      })
      .then((guardAvailable) => {
        if (!guardAvailable) {
          const warmupError = this.securityGuard.getWarmupError();
          console.warn(`[Memory] Security guard warmup failed: ${warmupError}`);
        } else {
          console.log('[Memory] Security guard ready');
        }
      })
      .catch((err) => {
        console.warn('[Memory] QMD bootstrap/guard warmup failed:', err instanceof Error ? err.message : err);
      });

    // Run catchup in background so ingestion does not block querying
    if (this.ingester) {
      console.log('[Memory] Catching up on missed messages (background)...');
      this.catchup()
        .then((catchupResult) => {
          console.log(
            `[Memory] Catchup complete: ${catchupResult.channelsCaughtUp} channels, ` +
              `${catchupResult.threadsCaughtUp} threads, ` +
              `${catchupResult.newChannelsDiscovered} new channels, ` +
              `${catchupResult.messagesFound} messages`
          );
          if (catchupResult.errors.length > 0) {
            console.warn(`[Memory] Catchup errors: ${catchupResult.errors.join(', ')}`);
          }
        })
        .catch((err) => {
          console.error('[Memory] Catchup failed:', err instanceof Error ? err.message : err);
        });
    }
  }

  /**
   * Catch up on messages missed during downtime
   */
  private async catchup(): Promise<CatchupResult> {
    if (!this.ingester) {
      return {
        channelsCaughtUp: 0,
        threadsCaughtUp: 0,
        newChannelsDiscovered: 0,
        messagesFound: 0,
        errors: ['No ingester available'],
      };
    }
    return this.ingester.catchup();
  }

  /**
   * If the memory path has existing content (e.g. from init container clone) and QMD is
   * available, ensure the collection exists and run a full index/embed so search works.
   */
  private async bootstrapQmdIndexIfNeeded(): Promise<void> {
    const available = await isQmdAvailable();
    if (!available) {
      return;
    }

    const mp = this.memoryConfig.memoryPath;
    const slackDir = path.join(mp, 'slack');
    const manualDir = path.join(mp, 'manual');

    const hasAnyMd = (dir: string): boolean => {
      try {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isFile() && e.name.endsWith('.md')) return true;
          if (e.isDirectory() && hasAnyMd(full)) return true;
        }
      } catch {
        // ignore
      }
      return false;
    };

    const hasContent =
      (fs.existsSync(slackDir) && hasAnyMd(slackDir)) ||
      (fs.existsSync(manualDir) && hasAnyMd(manualDir));
    if (!hasContent) return;

    const indexLocation = process.env.INDEX_PATH || '~/.cache/qmd';
    console.log(
      `[Memory] Existing content detected, ensuring QMD collection and indexing (index: ${indexLocation})...`
    );
    const bootstrapTimeoutMs = 5 * 60 * 1000; // 5 minutes
    const bootstrapPromise = (async () => {
      const t0 = Date.now();
      console.log('[Memory] Running qmdEnsureCollection...');
      await qmdEnsureCollection(this.memoryConfig.qmdCollectionName, mp);
      console.log(`[Memory] qmdEnsureCollection done in ${Date.now() - t0}ms`);
      const t1 = Date.now();
      console.log('[Memory] Running qmdRefresh (update + embed)...');
      const refreshed = await qmdRefresh(this.memoryConfig.qmdCollectionName);
      console.log(`[Memory] qmdRefresh done in ${Date.now() - t1}ms (success: ${refreshed})`);
      return refreshed;
    })();
    const timeoutPromise = new Promise<false>((_, reject) =>
      setTimeout(() => reject(new Error('QMD bootstrap timeout')), bootstrapTimeoutMs)
    );
    try {
      const refreshed = await Promise.race([bootstrapPromise, timeoutPromise]);
      if (refreshed) {
        console.log('[Memory] QMD index bootstrap complete.');
      } else {
        console.warn(
          '[Memory] QMD index bootstrap failed (search may be empty until new content is ingested).'
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Memory] QMD bootstrap did not complete: ${msg}. Service will start; search may be empty until indexed.`
      );
    }
  }

  /**
   * Start periodic tick interval to process dirty channels
   */
  private startTickInterval(): void {
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
    }

    this.tickInterval = setInterval(async () => {
      if (!this.ingester) return;

      const dirtyCount = this.ingester.getDirtyChannelCount();
      if (dirtyCount > 0) {
        console.log(`[Memory] Processing ${dirtyCount} dirty channels...`);
        const result = await this.ingester.fetchAndProcessDirtyChannels();
        if (result.memoriesCreated > 0 || result.memoriesUpdated > 0) {
          console.log(
            `[Memory] Tick complete: ${result.memoriesCreated} created, ${result.memoriesUpdated} updated`
          );
        }
      }
    }, TICK_INTERVAL_MS);

    console.log(`[Memory] Started tick interval (every ${TICK_INTERVAL_MS / 1000}s)`);
  }

  private async subscribeToTopics(): Promise<void> {
    if (!this.nats) return;

    // Subscribe to channel messages (for incident ingestion)
    await this.nats.subscribe(
      Topics.memoryChannelMessage(),
      async (msg: MemoryChannelMessage) => {
        await this.handleChannelMessage(msg);
      }
    );
    console.log(`[Memory] Subscribed to ${Topics.memoryChannelMessage()}`);

    // Subscribe to investigation complete events
    await this.nats.subscribe(
      Topics.memoryInvestigationComplete(),
      async (msg: MemoryInvestigationComplete) => {
        await this.handleInvestigationComplete(msg);
      }
    );
    console.log(`[Memory] Subscribed to ${Topics.memoryInvestigationComplete()}`);

    // Subscribe to search requests
    await this.nats.subscribe(
      Topics.memorySearchRequest(),
      async (msg: MemorySearchRequest) => {
        const response = await this.handleSearchRequest(msg);
        // Publish response to dedicated topic
        await this.nats!.publish(
          Topics.memorySearchResponse(msg.requestId),
          response
        );
      }
    );
    console.log(`[Memory] Subscribed to ${Topics.memorySearchRequest()}`);

    // Request/reply: daemon memory search (for investigation context)
    await this.nats.respondTo<MemoryDaemonSearchRequest, MemoryDaemonSearchResponse>(
      Topics.memoryDaemonSearch(),
      async (req) => this.handleDaemonSearch(req)
    );
    console.log(`[Memory] Responding to ${Topics.memoryDaemonSearch()}`);

    // Request/reply: read raw Slack chat file
    await this.nats.respondTo<MemoryReadRawRequest, MemoryReadRawResponse>(
      Topics.memoryReadRaw(),
      async (req) => this.handleReadRaw(req)
    );
    console.log(`[Memory] Responding to ${Topics.memoryReadRaw()}`);

    // Request/reply: classify "remember X" as directive, user_preference, or fact
    await this.nats.respondTo<MemoryClassifyRequest, MemoryClassifyResponse>(
      Topics.memoryClassify(),
      async (req) => this.classifier.classify(req.text)
    );
    console.log(`[Memory] Responding to ${Topics.memoryClassify()}`);

    // Request/reply: sync directives (append/remove/read)
    await this.nats.respondTo<MemorySyncDirectivesRequest, MemorySyncDirectivesResponse>(
      Topics.memorySyncDirectives(),
      async (req) => this.directives.handleRequest(req)
    );
    console.log(`[Memory] Responding to ${Topics.memorySyncDirectives()}`);

    // Request/reply: QMD refresh (after manual memory write)
    await this.nats.respondTo<MemoryRefreshRequest, MemoryRefreshResponse>(
      Topics.memoryRefresh(),
      async (_req) => this.handleMemoryRefresh()
    );
    console.log(`[Memory] Responding to ${Topics.memoryRefresh()}`);

    // Request/reply: trigger synthesis manually
    await this.nats.respondTo<MemorySynthesisRequest, MemorySynthesisResponse>(
      Topics.memorySynthesis(),
      async (req) => this.synthesis.run(req.force)
    );
    console.log(`[Memory] Responding to ${Topics.memorySynthesis()}`);

    // Request/reply: extract lessons from completed session
    await this.nats.respondTo<MemoryLessonsRequest, MemoryLessonsResponse>(
      Topics.memoryLessons(),
      async (req) => this.lessons.processSession(req.summary, req.sessionId)
    );
    console.log(`[Memory] Responding to ${Topics.memoryLessons()}`);

    // Request/reply: save a single lesson in real-time (during session)
    await this.nats.respondTo<MemoryLessonSaveRequest, MemoryLessonSaveResponse>(
      Topics.memoryLessonSave(),
      async (req) => this.lessons.appendLesson(req.lesson, req.category)
    );
    console.log(`[Memory] Responding to ${Topics.memoryLessonSave()}`);
  }

  /** Max time we allow search to take so we reply before the daemon's 5s timeout */
  private static readonly DAEMON_SEARCH_TIMEOUT_MS = 4000;

  private async handleDaemonSearch(
    req: MemoryDaemonSearchRequest
  ): Promise<MemoryDaemonSearchResponse> {
    const startTime = Date.now();
    const queryPreview = req.query.length > 80 ? `${req.query.slice(0, 80)}...` : req.query;
    console.log(`[Memory] Daemon search request: "${queryPreview}"`);
    if (!this.responder) {
      console.warn('[Memory] Daemon search: no responder, returning empty');
      return {
        memoryContext: null,
        resultCount: 0,
        durationMs: Date.now() - startTime,
      };
    }
    const timeoutMs = MemoryService.DAEMON_SEARCH_TIMEOUT_MS;
    const responder = this.responder;
    const searchPromise = (async () => {
      const results = await responder.search(req.query);
      const memoryContext = results.length > 0
        ? responder.formatContextForInvestigation(results)
        : null;
      return { memoryContext, resultCount: results.length };
    })();
    const timeoutPromise = new Promise<{ memoryContext: null; resultCount: 0 }>((resolve) =>
      setTimeout(() => resolve({ memoryContext: null, resultCount: 0 }), timeoutMs)
    );
    let memoryContext: string | null = null;
    let resultCount = 0;
    try {
      const outcome = await Promise.race([searchPromise, timeoutPromise]);
      memoryContext = outcome.memoryContext;
      resultCount = outcome.resultCount;
    } catch (err) {
      console.warn('[Memory] Daemon search failed:', err instanceof Error ? err.message : err);
    }
    const durationMs = Date.now() - startTime;
    const timedOut = durationMs >= timeoutMs;
    // Always log outcome so we can see whether search ran, timed out, or failed
    if (timedOut) {
      console.warn(`[Memory] Daemon search timed out after ${timeoutMs}ms (returning empty)`);
    } else if (resultCount > 0) {
      console.log(`[Memory] Daemon search OK: ${resultCount} results (${durationMs}ms)`);
    } else {
      console.log(`[Memory] Daemon search OK: 0 results (${durationMs}ms)`);
    }
    return {
      memoryContext,
      resultCount,
      durationMs,
    };
  }

  /**
   * Handle read-raw requests — returns the full raw Slack chat file.
   * Path is validated to stay within the memory directory to prevent traversal.
   */
  private async handleReadRaw(
    req: MemoryReadRawRequest
  ): Promise<MemoryReadRawResponse> {
    const requestedPath = req.path;
    console.log(`[Memory] Read-raw request: "${requestedPath}"`);

    if (!requestedPath) {
      return { content: null, error: 'Missing path' };
    }

    // Resolve to absolute path within memory directory
    const memoryRoot = this.memoryConfig.memoryPath;
    const resolved = path.resolve(memoryRoot, requestedPath);

    // Security: ensure resolved path is within the memory directory
    if (!resolved.startsWith(path.resolve(memoryRoot))) {
      console.warn(`[Memory] Read-raw path traversal blocked: "${requestedPath}"`);
      return { content: null, error: 'Invalid path' };
    }

    try {
      const content = fs.readFileSync(resolved, 'utf-8');
      console.log(`[Memory] Read-raw OK: ${requestedPath} (${content.length} chars)`);
      return { content };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Memory] Read-raw failed: ${msg}`);
      return { content: null, error: `File not found: ${requestedPath}` };
    }
  }

  private async handleChannelMessage(msg: MemoryChannelMessage): Promise<void> {
    if (!this.ingester) {
      console.warn('[Memory] No ingester available, ignoring channel message');
      return;
    }

    // Check if channel matches by ID (rename-proof) or by incident glob patterns
    const matchesIncident = matchesIncidentPattern(msg.channelName, this.memoryConfig.incidentChannelPatterns);
    const matchesInclude = shouldIncludeChannel(msg.channelId, msg.channelName, this.memoryConfig);
    if (!matchesIncident && !matchesInclude) {
      return;
    }

    console.log(`[Memory] Channel message from monitored channel: ${msg.channelName} (${msg.channelId})`);

    // Mark channel as dirty - will be fetched and processed on next tick
    this.ingester.markChannelDirty(msg.channelId, msg.channelName);
  }

  private async handleInvestigationComplete(msg: MemoryInvestigationComplete): Promise<void> {
    console.log(`[Memory] Investigation complete: ${msg.channel}/${msg.threadTs}`);

    // Process the investigation immediately (ingestion)
    if (this.ingester) {
      const filePath = await this.ingester.processInvestigation(msg.channel, msg.channel, msg.threadTs);
      if (filePath) {
        console.log(`[Memory] Ingested investigation: ${filePath}`);
      }
    }

    // Extract lessons from the session summary (fire-and-forget, don't block ingestion)
    if (msg.summary && msg.sessionId) {
      this.lessons.processSession(msg.summary, msg.sessionId).catch((err) => {
        console.warn('[Memory] Lessons extraction failed (non-fatal):', err instanceof Error ? err.message : err);
      });
    }
  }

  private async handleSearchRequest(msg: MemorySearchRequest): Promise<MemorySearchResponse> {
    const startTime = Date.now();
    console.log(`[Memory] Search request: "${msg.query.substring(0, 50)}..."`);

    // Validate input with security guard
    const inputCheck = await this.securityGuard.validateInput(msg.query, msg.slackUserId);
    if (!inputCheck.safe) {
      console.warn(`[Memory] Search blocked by guard: ${inputCheck.reason}`);
      return {
        requestId: msg.requestId,
        hasRelevantMemories: false,
        formattedText: '',
        resultCount: 0,
        timestamp: new Date().toISOString(),
      };
    }

    // Perform search
    if (!this.responder) {
      console.warn('[Memory] No responder available');
      return {
        requestId: msg.requestId,
        hasRelevantMemories: false,
        formattedText: '',
        resultCount: 0,
        timestamp: new Date().toISOString(),
      };
    }

    const results = await this.responder.search(msg.query);
    const response = this.responder.formatResponse(results);

    console.log(`[Memory] Search completed: ${results.length} results (${Date.now() - startTime}ms)`);

    return {
      requestId: msg.requestId,
      hasRelevantMemories: response.hasRelevantMemories,
      formattedText: response.formattedText,
      resultCount: results.length,
      timestamp: new Date().toISOString(),
    };
  }

  private async handleMemoryRefresh(): Promise<MemoryRefreshResponse> {
    const t0 = Date.now();
    console.log('[Memory] Manual refresh triggered via NATS');
    try {
      const refreshed = await qmdRefresh(this.memoryConfig.qmdCollectionName);
      const durationMs = Date.now() - t0;
      console.log(`[Memory] Manual refresh ${refreshed ? 'OK' : 'failed'} (${durationMs}ms)`);
      return { success: refreshed, durationMs };
    } catch (err) {
      const durationMs = Date.now() - t0;
      const error = err instanceof Error ? err.message : String(err);
      console.warn(`[Memory] Manual refresh error: ${error}`);
      return { success: false, durationMs, error };
    }
  }

  /**
   * Bootstrap all context files to the daemon pod with retry.
   * Runs in background so the memory service can accept queries immediately.
   * Retries directives + context files until the daemon is reachable.
   */
  private async bootstrapAllContextFiles(): Promise<void> {
    const maxAttempts = 10;
    const baseDelayMs = 3_000;

    // Retry directives bootstrap (it has its own read/merge/write logic)
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const ok = await this.directives.bootstrap();
      if (ok) break;
      if (attempt < maxAttempts) {
        const delay = baseDelayMs * attempt;
        console.warn(`[Memory] Directives bootstrap failed (attempt ${attempt}/${maxAttempts}) — retrying in ${delay / 1000}s`);
        await new Promise(r => setTimeout(r, delay));
      } else {
        console.error(`[Memory] Directives bootstrap failed after ${maxAttempts} attempts`);
      }
    }

    // User prefs bootstrap (best-effort, single attempt — failures are per-file and non-critical)
    await this.directives.bootstrapUserPrefs();

    // Context files with their own per-file retry
    await this.bootstrapContextFile('synthesis/operational-context.md', 'operational-context.md');
    await this.bootstrapContextFile('lessons/lessons.md', 'lessons.md');

    console.log('[Memory] Context file bootstrap complete');
  }

  /**
   * Push a file from the memory git repo to the daemon pod on startup.
   * This ensures context files survive daemon pod restarts.
   * Retries with backoff since the daemon may still be starting up (503).
   */
  private async bootstrapContextFile(gitRelPath: string, contextFileName: string): Promise<void> {
    const filePath = path.join(this.memoryConfig.memoryPath, gitRelPath);
    if (!fs.existsSync(filePath)) return;

    const content = fs.readFileSync(filePath, 'utf-8').trim();
    if (!content) return;

    const maxAttempts = 10;
    const baseDelayMs = 3_000;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.nats!.request<
          import('../nats/types').ContextFileWriteRequest,
          import('../nats/types').ContextFileWriteResponse
        >(
          Topics.contextFileWrite(),
          { file: contextFileName as import('../nats/types').ContextFileName, content },
          { timeout: 5_000 }
        );
        if (res.success) {
          console.log(`[Memory] Bootstrapped ${contextFileName} to daemon (${content.length} chars)`);
          return;
        }
        console.warn(`[Memory] Bootstrap ${contextFileName}: daemon returned success=false (attempt ${attempt}/${maxAttempts})`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < maxAttempts) {
          const delay = baseDelayMs * attempt;
          console.warn(`[Memory] Bootstrap ${contextFileName} failed (attempt ${attempt}/${maxAttempts}): ${msg.slice(0, 100)} — retrying in ${delay / 1000}s`);
          await new Promise(r => setTimeout(r, delay));
        } else {
          console.error(`[Memory] Bootstrap ${contextFileName} failed after ${maxAttempts} attempts: ${msg.slice(0, 200)}`);
        }
      }
    }
  }

  async shutdown(): Promise<void> {
    console.log('[Memory] Shutting down...');

    // Stop tick interval
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }

    // Process any remaining dirty channels before shutdown
    if (this.ingester && this.ingester.getDirtyChannelCount() > 0) {
      console.log('[Memory] Processing remaining dirty channels...');
      await this.ingester.fetchAndProcessDirtyChannels();
    }

    // Disconnect from NATS
    if (this.nats) {
      await this.nats.disconnect();
    }

    console.log('[Memory] Shutdown complete');
  }
}

// =============================================================================
// Main Entry Point
// =============================================================================

async function main(): Promise<void> {
  // If GitHub App credentials are set, start auto-refreshing installation tokens
  // so git push/pull operations don't fail when the 1-hour token expires.
  const tokenManager = await createTokenManagerFromEnv();
  if (tokenManager) {
    console.log('[Memory] GitHub App token manager started (auto-refresh enabled)');
  }

  const service = new MemoryService();

  // Handle shutdown signals
  const shutdown = async () => {
    tokenManager?.stop();
    await service.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    await service.start();
  } catch (error) {
    console.error('[Memory] Failed to start service:', error);
    process.exit(1);
  }
}

main();
