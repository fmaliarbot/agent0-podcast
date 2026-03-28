/**
 * Agent0 Slack Bot
 *
 * Listens to Slack messages and bridges to the investigation daemon via NATS.
 * Uses Slack Bolt framework for event handling.
 */

import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { initSecrets } from '../utils';
import { App, LogLevel } from '@slack/bolt';
import { NATSClient, createNATSClient, Topics } from '../nats';
import {
  InvestigationRequest,
  InvestigationResponseChunk,
  InvestigationComplete,
  BotnetRequest,
  BotnetResponse,
  SlackIncomingMessage,
  SlackFile,
  ThreadMessage,
  AppContext,
  CodeChangeRequest,
  CoordinatorStatusUpdate,
  CodeChangeApproval,
  ChildAgentResponseChunk,
  SessionLookupRequest,
  SessionLookupResponse,
  SessionUpdateRequest,
  SessionUpdateResponse,
  DaemonReadyMessage,
  ProviderSelectionRequest,
  CLIProvider,
  MemoryChannelMessage,
  ScheduledTaskTrigger,
  PollStatusEvent,
} from '../nats/types';
import { getMemoryConfig, matchesIncidentPattern, shouldIncludeChannel } from '../memory/types';
// Note: CodeChangeCoordinator runs in the daemon, not the slack-bot
// The slack-bot sends code change requests via NATS to the daemon
import { CommandParser, ParsedCommand } from './command-parser';
import {
  decodeFigmaTokenPayload,
} from '../utils/figma-credentials';
import { ContextGatherer } from './context-gatherer';
import type { SkillValidationReport } from '../daemon/skill-validator';
import { GuardService, getGuard, QueryClassification } from '../guard';
import { RoleResolver } from './role-resolver';
import { rbacConfig } from '../rbac/config';
import { v4 as uuidv4 } from 'uuid';
import {
  reconstructInvestigationInfo,
  isCodingSession,
  isInvestigationSession,
  buildChildAgentThreadFromLookup,
  type InvestigationInfo,
} from './session-recovery';
import {
  runOllamaBenchmark,
  formatBenchmarkResult,
  type OllamaBenchmarkConfig,
} from '../guard/ollama-benchmark';

interface SlackBotConfig {
  botToken: string;
  signingSecret: string;
  appToken: string; // For Socket Mode
  natsUrl?: string;
  natsCredentials?: string;
  channels?: string[]; // Channels to monitor (empty = all mentioned)
  codingChannelId?: string; // #agent0-coding channel for code changes
  adminChannelId?: string;  // #agent0-admin channel for guard review + admin actions
  linearTeamId?: string;    // Default Linear team for tickets
  plansRepoPath?: string;   // Path to @plans repo
  dryRun?: boolean;         // Log Slack messages instead of posting (for e2e testing)
}

// Bot identifier for multi-instance support (e.g., 'bot1', 'bot2')
const BOT_ID = process.env.BOT_ID || 'default';

// NOTE: State file has been REMOVED in favor of filesystem-based session metadata
// The daemon's .agent0.json files in /repos/sessions/ are now the source of truth
// This bot only keeps transient UI state (statusMessageTs, textBuffer, etc.) in memory

// InvestigationInfo type is imported from ./session-recovery

// Track pending clarifications so we can continue when user responds
interface PendingClarification {
  originalPrompt: string;
  classification: any;
  channel: string;
  threadTs: string;
  userId: string;
  createdAt: Date;
}

/**
 * ChildAgentThread - In-memory cache for child agent thread info
 *
 * Persistent fields (originalChannel, originalThreadTs, linkPosted) are stored
 * in daemon's ChildAgentMetadata and looked up via NATS on-demand.
 *
 * This in-memory cache is used for:
 * 1. Quick lookup when posting response chunks to coding threads
 * 2. Avoiding duplicate thread creation during message bursts
 *
 * On restart, cache is empty and entries are recreated when:
 * - A child agent response chunk arrives (triggers thread creation or lookup)
 */
interface ChildAgentThread {
  coordinatorId: string;
  repo: string;
  codingChannelThreadTs: string;  // Thread in #agent0-coding
  originalChannel: string;         // Original investigation channel
  originalThreadTs: string;        // Original investigation thread
  linkPosted: boolean;             // Whether we posted link to original thread
}

interface FlaggedResponse {
  investigationId: string;
  channel: string;
  threadTs: string;
  response: string;
  reason: string;
  flaggedAt: string;
  query: string;
  userId?: string;
}

interface BlockedQuery {
  channel: string;
  threadTs?: string;
  userId: string;
  userName: string;
  prompt: string;
  app: any;
  context?: any;
  files?: SlackFile[];
  threadContext?: ThreadMessage[];
  messageTs?: string;
  userEmail?: string;
  reason: string;
  blockedAt: string;
  blockedBy: 'security' | 'classification';
}

class Agent0SlackBot {
  private app: App;
  private nats: NATSClient | null = null;
  private config: SlackBotConfig;
  private commandParser: CommandParser;
  private contextGatherer: ContextGatherer;
  private guard: GuardService;
  private roleResolver: RoleResolver;
  // Note: coordinator runs in daemon, not slack-bot - we route via NATS
  private activeInvestigations: Map<string, InvestigationInfo> = new Map();
  private pendingClarifications: Map<string, PendingClarification> = new Map(); // key: channel:threadTs
  private childAgentThreads: Map<string, ChildAgentThread> = new Map(); // key: coordinatorId:repo
  private childAgentThreadsByThread: Map<string, { coordinatorId: string; repo: string }> = new Map(); // key: threadTs -> lookup
  private childAgentThreadsCreating: Set<string> = new Set(); // Track threads being created (prevent race condition)
  // Memory service support
  private channelNameCache: Map<string, string> = new Map(); // channelId -> channelName
  private memoryConfig = getMemoryConfig();
  private childAgentFollowupMessages: Map<string, string> = new Map(); // key: coordinatorId:repo -> "Following up..." message ts
  private pollStatusMessages: Map<string, string> = new Map(); // key: pollName -> Slack message ts
  private pendingFlaggedResponses: Map<string, FlaggedResponse> = new Map();
  private pendingBlockedQueries: Map<string, BlockedQuery> = new Map();
  private ollamaWarmedUp: boolean = false; // Block requests until Ollama model is loaded
  // Message deduplication - track recently processed message timestamps to prevent duplicate handling
  // (Slack socket mode can sometimes deliver duplicate events during reconnection)
  private recentlyProcessedMessages: Set<string> = new Set();
  private readonly MESSAGE_DEDUP_TTL_MS = 60000; // Keep message IDs for 60 seconds
  // Daemon ready tracking - queue messages until daemon is ready
  private daemonReady: boolean = false;
  private messageQueue: SlackIncomingMessage[] = [];
  // Heartbeat tracking - detect daemon down if no heartbeat for 60s
  private lastHeartbeat: number = 0;
  private heartbeatCheckInterval: NodeJS.Timeout | null = null;
  private readonly HEARTBEAT_TIMEOUT_MS = 60000; // Mark daemon as down after 60s without heartbeat
  // Bot's Slack user ID (from auth.test) - used to require @mention in thread replies
  private botSlackUserId: string | null = null;
  private slackUserNameCache: Map<string, string> = new Map();

  constructor(config: SlackBotConfig) {
    this.config = config;
    this.commandParser = new CommandParser();
    this.contextGatherer = new ContextGatherer();
    this.guard = getGuard();

    this.app = new App({
      token: config.botToken,
      signingSecret: config.signingSecret,
      appToken: config.appToken,
      socketMode: true,
      logLevel: LogLevel.INFO,
    });

    this.roleResolver = new RoleResolver(this.app.client);

    // Wrap Slack client methods for dry-run mode (logs instead of posting)
    if (this.config.dryRun) {
      console.log('[Slack] DRY-RUN mode enabled - messages will be logged, not posted');
      this.wrapClientForDryRun();
    }

    this.setupEventHandlers();
  }

  async start(): Promise<void> {
    console.log('='.repeat(60));
    console.log(`Agent0 Slack Bot (${BOT_ID})`);
    console.log('='.repeat(60));

    const guardAvailable = await this.guard.isAvailable();
    if (guardAvailable) {
      console.log('[Guard] LLM backend is available - full protection enabled');
    } else {
      console.warn('[Guard] LLM backend not available - using regex-only protection (reduced security)');
    }

    // NOTE: No state file to load - session data comes from daemon metadata via NATS
    console.log('[Slack] Session state will be queried from daemon on-demand');

    // Connect to NATS
    this.nats = await createNATSClient({
      servers: this.config.natsUrl,
      credentials: this.config.natsCredentials,
      name: 'agent0-slack',
    });

    // Note: Code change coordinator runs in the daemon, not the slack-bot
    // The slack-bot sends code change requests via NATS to the daemon
    // We just need codingChannelId to know where to post status updates
    if (this.config.codingChannelId) {
      console.log('[Slack] Code change routing enabled (via daemon)');
    }

    // Subscribe to investigation responses
    await this.subscribeToResponses();

    // Start Slack app
    await this.app.start();

    // Resolve bot's Slack user ID for requiring @mention in thread replies
    try {
      const auth = await this.app.client.auth.test();
      if (auth.user_id) {
        this.botSlackUserId = auth.user_id;
        console.log(`[Slack] Bot Slack user ID: ${this.botSlackUserId} (thread replies require @mention)`);
      }
    } catch (err) {
      console.warn('[Slack] Could not get bot user ID from auth.test:', err);
    }

    // Warm up Ollama in background (don't block startup)
    this.warmupOllama();

    console.log('');
    console.log('Slack bot is running!');
    console.log('='.repeat(60));
  }

  /**
   * Warm up Ollama model to avoid cold start delays.
   * Retries every 5 seconds until successful.
   */
  private formatElapsed(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remainMins = mins % 60;
    return remainMins > 0 ? `${hrs}h ${remainMins}m` : `${hrs}h`;
  }

  private async warmupOllama(): Promise<void> {
    const success = await this.guard.warmup();
    if (success) {
      this.ollamaWarmedUp = true;
      console.log('[Slack] Ollama model ready - accepting requests');
    } else {
      // Retry after 5 seconds
      console.log('[Slack] Retrying Ollama warmup in 5s...');
      setTimeout(() => this.warmupOllama(), 5000);
    }
  }

  // --- File handling ---

  // File extensions we treat as text (include content in prompt)
  private static TEXT_EXTENSIONS = new Set([
    '.txt', '.md', '.json', '.yaml', '.yml', '.log',
    '.csv', '.xml', '.html', '.sql', '.graphql',
    '.ex', '.exs', '.ts', '.js', '.py', '.go', '.rb', '.proto',
    '.sh', '.bash', '.zsh', '.env', '.toml', '.ini', '.cfg',
  ]);

  // File extensions we treat as images (save to temp, pass path)
  private static IMAGE_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp',
  ]);

  // Max size for text files (100KB) to avoid bloating prompts
  private static MAX_TEXT_FILE_SIZE = 100 * 1024;

  /**
   * Get channel name from channel ID (with caching)
   */
  private async getChannelName(channelId: string): Promise<string | null> {
    // Check cache first
    if (this.channelNameCache.has(channelId)) {
      return this.channelNameCache.get(channelId)!;
    }

    try {
      const result = await this.app.client.conversations.info({ channel: channelId });
      if (result.ok && result.channel) {
        const name = (result.channel as any).name || channelId;
        this.channelNameCache.set(channelId, name);
        return name;
      }
    } catch (err) {
      console.warn(`[Slack] Failed to get channel name for ${channelId}:`, err);
    }
    return null;
  }

  /**
   * Notify memory service about a message in a monitored channel
   */
  private async notifyMemoryService(channelId: string, channelName: string, messageTs: string, threadTs?: string): Promise<void> {
    if (!this.nats) return;

    // Check if this channel matches by ID (rename-proof) or by incident glob patterns
    const matchesIncident = matchesIncidentPattern(channelName, this.memoryConfig.incidentChannelPatterns);
    const matchesInclude = shouldIncludeChannel(channelId, channelName, this.memoryConfig);
    if (!matchesIncident && !matchesInclude) {
      return;
    }

    console.log(`[Slack] Notifying memory service: channel=${channelName} ts=${messageTs}`);

    const msg: MemoryChannelMessage = {
      channelId,
      channelName,
      messageTs,
      threadTs,
      timestamp: new Date().toISOString(),
    };

    try {
      await this.nats.publish(Topics.memoryChannelMessage(), msg);
    } catch (err) {
      console.error('[Slack] Failed to notify memory service:', err);
    }
  }

  /**
   * Download files attached to a Slack message.
   * - Text files: downloads content as string
   * - Images: saves to /tmp/slack-files/ and returns path
   * - Other files: skipped with warning
   */
  private async downloadSlackFiles(files: any[], token: string): Promise<SlackFile[]> {
    const result: SlackFile[] = [];
    const tempDir = '/tmp/slack-files';

    // Ensure temp directory exists
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    for (const file of files) {
      try {
        const ext = path.extname(file.name || '').toLowerCase();
        const isText = Agent0SlackBot.TEXT_EXTENSIONS.has(ext);
        const isImage = Agent0SlackBot.IMAGE_EXTENSIONS.has(ext);

        if (!isText && !isImage) {
          console.log(`[Slack] Skipping unsupported file type: ${file.name} (${file.mimetype})`);
          continue;
        }

        // Skip large text files
        if (isText && file.size > Agent0SlackBot.MAX_TEXT_FILE_SIZE) {
          console.log(`[Slack] Skipping large text file: ${file.name} (${file.size} bytes)`);
          continue;
        }

        // Download file from Slack
        const response = await fetch(file.url_private, {
          headers: { Authorization: `Bearer ${token}` },
        });

        if (!response.ok) {
          console.warn(`[Slack] Failed to download file ${file.name}: ${response.status}`);
          continue;
        }

        const slackFile: SlackFile = {
          id: file.id,
          name: file.name,
          mimetype: file.mimetype,
          size: file.size,
        };

        if (isText) {
          // For text files, read content as string
          slackFile.content = await response.text();
          console.log(`[Slack] Downloaded text file: ${file.name} (${slackFile.content.length} chars)`);
        } else if (isImage) {
          // For images, save to temp directory
          const buffer = await response.arrayBuffer();
          const localPath = path.join(tempDir, `${file.id}${ext}`);
          fs.writeFileSync(localPath, Buffer.from(buffer));
          slackFile.localPath = localPath;
          console.log(`[Slack] Saved image file: ${file.name} -> ${localPath}`);
        }

        result.push(slackFile);
      } catch (err) {
        console.warn(`[Slack] Error processing file ${file.name}:`, err);
      }
    }

    return result;
  }

  /**
   * Build prompt section for attached files
   */
  private buildFilePromptSection(files: SlackFile[]): string {
    if (!files || files.length === 0) return '';

    const sections: string[] = ['\n\n---\n**Attached Files:**'];

    for (const file of files) {
      if (file.content) {
        // Text file - include content
        sections.push(`\n**${file.name}** (${file.mimetype}):\n\`\`\`\n${file.content}\n\`\`\``);
      } else if (file.localPath) {
        // Image file - instruct Claude to read it
        sections.push(`\n**${file.name}** (${file.mimetype}): Read the image file at: ${file.localPath}`);
      }
    }

    return sections.join('');
  }

  /**
   * Fetch messages in a thread for context
   * @param channel - Slack channel ID
   * @param threadTs - Thread parent timestamp
   * @param currentMessageTs - Current message timestamp to exclude
   * @param afterTs - Optional: only fetch messages after this timestamp (for follow-ups to avoid duplication)
   */
  private extractMessageContent(msg: { text?: string; attachments?: any[]; blocks?: any[] }): string {
    const parts: string[] = [];

    if (msg.text) {
      parts.push(msg.text);
    }

    if (msg.attachments?.length) {
      for (const att of msg.attachments) {
        if (att.pretext) parts.push(att.pretext);
        if (att.title) {
          parts.push(att.title_link ? `${att.title}: ${att.title_link}` : att.title);
        }
        if (att.text && att.text !== msg.text) parts.push(att.text);
        if (!att.text && att.fallback) parts.push(att.fallback);
      }
    }

    if (msg.blocks?.length && !msg.text) {
      for (const block of msg.blocks) {
        if (block.type === 'section' && block.text?.text) {
          parts.push(block.text.text);
        }
        if (block.type === 'rich_text') {
          for (const element of block.elements || []) {
            for (const item of element.elements || []) {
              if (item.type === 'text' && item.text) parts.push(item.text);
              if (item.type === 'link' && item.url) parts.push(item.url);
            }
          }
        }
      }
    }

    const content = parts.join('\n');
    const MAX_ATTACHMENT_CHARS = 500;
    if (msg.text && content.length > msg.text.length + MAX_ATTACHMENT_CHARS) {
      return msg.text + '\n' + content.slice(msg.text.length + 1, msg.text.length + 1 + MAX_ATTACHMENT_CHARS) + '…';
    }
    return content;
  }

  private async fetchThreadContext(
    channel: string,
    threadTs: string,
    currentMessageTs: string,
    afterTs?: string
  ): Promise<ThreadMessage[]> {
    try {
      const result = await this.app.client.conversations.replies({
        channel,
        ts: threadTs,
        limit: 100,
      });

      if (!result.messages || result.messages.length === 0) {
        return [];
      }

      const messages: ThreadMessage[] = [];
      for (const msg of result.messages) {
        if (msg.ts === currentMessageTs) {
          continue;
        }
        if (afterTs && msg.ts && msg.ts <= afterTs) {
          continue;
        }

        const content = this.extractMessageContent(msg);
        if (!content) {
          continue;
        }

        messages.push({
          userId: msg.user || '',
          text: content,
          ts: msg.ts || '',
          isBot: !!msg.bot_id,
          botName: (msg as any).bot_profile?.name || (msg as any).username || undefined,
        });
      }

      const filterInfo = afterTs ? ` (after ${afterTs})` : '';
      console.log(`[Slack] Fetched ${messages.length} thread context messages for thread ${threadTs}${filterInfo}`);
      return messages;
    } catch (error) {
      console.warn(`[Slack] Failed to fetch thread context: ${error}`);
      return [];
    }
  }

  /**
   * Build prompt section for thread context
   * Formats prior thread messages as context for the current request
   */
  private async buildThreadContextSection(threadContext: ThreadMessage[]): Promise<string> {
    if (!threadContext || threadContext.length === 0) return '';

    const sections: string[] = ['---\n**Thread Context (prior messages):**\n'];

    for (const msg of threadContext) {
      let sender: string;
      if (msg.isBot) {
        const isAgent0 = msg.botName && /^agent0$/i.test(msg.botName);
        sender = isAgent0 ? '[Agent0]' : `[Bot: ${msg.botName || 'Unknown Bot'}]`;
      } else {
        const name = this.slackUserNameCache.get(msg.userId) || msg.userId;
        sender = `<@${msg.userId}> (${name})`;
      }
      const resolvedText = await this.resolveSlackMentions(msg.text);
      sections.push(`${sender}: ${resolvedText}\n`);
    }

    sections.push('---\n\n**Current request:**\n');
    return sections.join('');
  }

  /**
   * Replace <@USERID> mentions with "displayName (Slack: USERID)" so Claude has
   * both a human-readable name and the Slack ID for tagging in responses.
   */
  private async resolveSlackMentions(text: string): Promise<string> {
    const mentionPattern = /<@([A-Z0-9]+)>/g;
    const matches = [...text.matchAll(mentionPattern)];
    if (matches.length === 0) return text;

    let resolved = text;
    for (const match of matches) {
      const userId = match[1];
      if (this.botSlackUserId && userId === this.botSlackUserId) continue;

      let displayName = this.slackUserNameCache.get(userId);
      if (!displayName) {
        try {
          const info = await this.app.client.users.info({ user: userId });
          displayName = info.user?.profile?.display_name
            || info.user?.profile?.real_name
            || info.user?.real_name
            || userId;
          this.slackUserNameCache.set(userId, displayName);
        } catch {
          displayName = userId;
        }
      }
      const replacement = displayName !== userId
        ? `${displayName} (Slack: ${userId})`
        : userId;
      resolved = resolved.replace(new RegExp(`<@${userId}>`, 'g'), replacement);
    }
    return resolved;
  }

  // --- Dry-run mode support ---

  /**
   * Wrap Slack client methods to log instead of posting (for e2e testing)
   */
  private wrapClientForDryRun(): void {
    // Store a counter for generating mock timestamps
    let msgCounter = 0;

    // Wrap chat.postMessage
    this.app.client.chat.postMessage = async (args: any) => {
      const truncatedText = args.text?.length > 200
        ? args.text.substring(0, 200) + '...'
        : args.text;
      console.log('[Slack DRY-RUN] postMessage:', {
        channel: args.channel,
        thread_ts: args.thread_ts,
        text: truncatedText,
        hasBlocks: !!args.blocks,
      });
      // Return mock response with fake timestamp
      const ts = `dry-${Date.now()}-${++msgCounter}`;
      return { ok: true, ts, channel: args.channel } as any;
    };

    // Wrap chat.update
    this.app.client.chat.update = async (args: any) => {
      const truncatedText = args.text?.length > 200
        ? args.text.substring(0, 200) + '...'
        : args.text;
      console.log('[Slack DRY-RUN] update:', {
        channel: args.channel,
        ts: args.ts,
        text: truncatedText,
        hasBlocks: !!args.blocks,
      });
      return { ok: true, ts: args.ts, channel: args.channel } as any;
    };

    // Wrap views.open
    this.app.client.views.open = async (args: any) => {
      console.log('[Slack DRY-RUN] views.open:', {
        trigger_id: args.trigger_id,
        viewType: args.view?.type,
      });
      return { ok: true, view: { id: `dry-view-${Date.now()}` } } as any;
    };
  }

  // NOTE: loadState() and saveState() have been REMOVED
  // Persistent state is now stored in daemon's .agent0.json metadata files
  // and queried via NATS session lookup/update
  //
  // The in-memory Maps (activeInvestigations, childAgentThreads, childAgentThreadsByThread)
  // now serve as caches only. They are rebuilt on-demand from daemon metadata.
  //
  // On restart:
  // - Investigations: recreated when follow-up arrives (via NATS session lookup)
  // - Child agent threads: recreated when response chunk arrives (via daemon metadata)

  // --- Session lookup methods (query daemon via NATS) ---

  /**
   * Query daemon for session info by various identifiers.
   * This is the new unified lookup that replaces local state lookups.
   */
  private async lookupSession(request: SessionLookupRequest): Promise<SessionLookupResponse | null> {
    if (!this.nats) return null;

    try {
      const response = await this.nats.request<SessionLookupRequest, SessionLookupResponse>(
        Topics.sessionLookup(),
        request,
        { timeout: 5000 }
      );
      return response.found ? response : null;
    } catch (error) {
      console.error('[Slack] Session lookup failed:', error);
      return null;
    }
  }

  /**
   * Update session metadata via daemon
   */
  private async updateSession(sessionId: string, updates: Record<string, any>): Promise<boolean> {
    if (!this.nats) return false;

    try {
      const response = await this.nats.request<SessionUpdateRequest, SessionUpdateResponse>(
        Topics.sessionUpdate(),
        { sessionId, updates },
        { timeout: 5000 }
      );
      return response.success;
    } catch (error) {
      console.error('[Slack] Session update failed:', error);
      return false;
    }
  }

  /**
   * Process messages that were queued while waiting for daemon to be ready
   */
  private async processQueuedMessages(): Promise<void> {
    if (this.messageQueue.length === 0) return;

    console.log(`[Slack] Processing ${this.messageQueue.length} queued messages`);
    const queue = this.messageQueue;
    this.messageQueue = [];

    for (const message of queue) {
      try {
        await this.handleMessage(message);
      } catch (error) {
        console.error('[Slack] Error processing queued message:', error);
      }
    }
  }

  private findInvestigationByShortId(shortId: string): string | null {
    for (const [fullId, info] of this.activeInvestigations) {
      if (info.shortId === shortId || fullId.startsWith(shortId)) {
        return fullId;
      }
    }
    return null;
  }

  private setupEventHandlers(): void {
    // DEBUG: Log ALL incoming events to diagnose missing message events
    this.app.use(async (args) => {
      const payload = (args as any).payload || {};
      const body = (args as any).body || {};
      const eventType = payload?.type || body?.event?.type || 'unknown';
      const subtype = payload?.subtype || body?.event?.subtype || '';
      const threadTs = payload?.thread_ts || body?.event?.thread_ts || '';
      console.log(`[Slack DEBUG] Incoming: type=${eventType} subtype=${subtype} thread_ts=${threadTs}`);
      await args.next();
    });

    // Handle app mentions (@Agent0)
    this.app.event('app_mention', async ({ event, client, say }) => {
      console.log(`[Slack] Mentioned in ${event.channel}: ${event.text}`);

      // Download any attached files
      let files: SlackFile[] = [];
      const eventFiles = (event as any).files;
      console.log(`[Slack] Event files check: hasFiles=${!!eventFiles} count=${eventFiles?.length || 0}`);
      if (eventFiles && eventFiles.length > 0) {
        console.log(`[Slack] Message has ${eventFiles.length} attached files:`, eventFiles.map((f: any) => f.name));
        files = await this.downloadSlackFiles(eventFiles, this.config.botToken);
      }

      // Fetch thread context if this is a mention in an existing thread
      let threadContext: ThreadMessage[] | undefined;
      const threadTs = event.thread_ts || event.ts;
      if (event.thread_ts && event.thread_ts !== event.ts) {
        // This is a mention in a thread with prior messages - fetch context
        // Check if this is a follow-up to an existing investigation
        const existingInvestigation = this.findInvestigationByThread(event.channel, event.thread_ts);
        const afterTs = existingInvestigation
          ? this.activeInvestigations.get(existingInvestigation)?.lastSentMessageTs
          : undefined;
        threadContext = await this.fetchThreadContext(
          event.channel,
          event.thread_ts,
          event.ts,
          afterTs
        );
      }

      await this.handleMessage({
        type: 'app_mention',
        userId: event.user || '',
        userName: '', // Will be fetched if needed
        channel: event.channel,
        threadTs: threadTs,
        messageTs: event.ts,
        text: event.text || '',
        mentioned: true,
        files: files.length > 0 ? files : undefined,
        threadContext: threadContext && threadContext.length > 0 ? threadContext : undefined,
      });
    });

    // Handle direct messages AND thread replies in active investigations
    this.app.event('message', async ({ event, client }) => {
      const msg = event as any;
      console.log(`[Slack] Message event: channel=${msg.channel} thread_ts=${msg.thread_ts} ts=${msg.ts} subtype=${msg.subtype} bot_id=${msg.bot_id}`);

      // Skip bot messages and message_changed events
      if ((event as any).bot_id || (event as any).subtype) {
        console.log(`[Slack] Skipping: bot_id=${msg.bot_id} subtype=${msg.subtype}`);
        return;
      }

      // Notify memory service about messages in monitored channels (async, non-blocking)
      this.getChannelName(msg.channel).then(channelName => {
        if (channelName) {
          this.notifyMemoryService(msg.channel, channelName, msg.ts, msg.thread_ts);
        }
      }).catch(err => {
        console.warn('[Slack] Failed to check channel for memory:', err);
      });

      // Check if this is a thread reply in an active investigation
      const isThreadReply = msg.thread_ts && msg.thread_ts !== msg.ts;
      const isInvestigationThread = isThreadReply && this.findInvestigationByThread(msg.channel, msg.thread_ts);

      // Thread replies require @mention of the bot; DMs do not
      const hasBotMention = this.botSlackUserId
        ? (msg.text || '').includes(`<@${this.botSlackUserId}>`)
        : false;
      const allowThreadReply = isInvestigationThread && (hasBotMention || !this.botSlackUserId);

      // Respond to DMs (always) or thread replies in active investigations (only with @mention)
      if (msg.channel_type === 'im' || allowThreadReply) {
        const logType = msg.channel_type === 'im' ? 'DM' : 'Thread reply';
        console.log(`[Slack] ${logType} from ${msg.user}: ${msg.text}`);

        // Download any attached files
        let files: SlackFile[] = [];
        if (msg.files && msg.files.length > 0) {
          console.log(`[Slack] Message has ${msg.files.length} attached files`);
          files = await this.downloadSlackFiles(msg.files, this.config.botToken);
        }

        // Fetch thread context for follow-ups to capture intermediate messages
        let threadContext: ThreadMessage[] | undefined;
        if (isInvestigationThread && msg.thread_ts) {
          // Get the "last sent" timestamp to only fetch new messages
          const investigationId = typeof isInvestigationThread === 'string'
            ? isInvestigationThread
            : this.findInvestigationByThread(msg.channel, msg.thread_ts);
          const afterTs = investigationId
            ? this.activeInvestigations.get(investigationId)?.lastSentMessageTs
            : undefined;
          threadContext = await this.fetchThreadContext(
            msg.channel,
            msg.thread_ts,
            msg.ts,
            afterTs
          );
        }

        await this.handleMessage({
          type: 'message',
          userId: msg.user,
          userName: '',
          channel: msg.channel,
          threadTs: msg.thread_ts || msg.ts,
          messageTs: msg.ts,
          text: msg.text,
          mentioned: hasBotMention, // thread replies only reach here when @mention is present (or botSlackUserId unknown)
          files: files.length > 0 ? files : undefined,
          threadContext: threadContext && threadContext.length > 0 ? threadContext : undefined,
        });
      }
    });

    // Handle button clicks (for context gathering)
    this.app.action(/^context_/, async ({ ack, body, client }) => {
      await ack();

      const action = (body as any).actions[0];
      const actionId = action.action_id;
      const value = action.value;

      console.log(`[Slack] Button clicked: ${actionId} = ${value}`);

      await this.handleContextResponse(body as any, actionId, value);
    });

    // Handle "Yes, create plan" button click for code change
    this.app.action('start_code_change', async ({ ack, body, client }) => {
      await ack();

      const action = (body as any).actions[0];
      const investigationId = action.value;
      const userId = (body as any).user?.id;
      const channel = (body as any).channel?.id;
      const messageTs = (body as any).message?.ts;

      console.log(`[Slack] Code change requested: id="${investigationId}" (len=${investigationId.length}) by user ${userId}, channel=${channel}, messageTs=${messageTs}`);
      console.log(`[Slack] Total investigations in memory: ${this.activeInvestigations.size}`);

      // Try to find investigation by full ID or short ID
      let info = this.activeInvestigations.get(investigationId);
      let resolvedId = investigationId;

      // Debug: Check if the exact key exists
      const hasKey = this.activeInvestigations.has(investigationId);
      console.log(`[Slack] Map.has("${investigationId}"): ${hasKey}`);

      // If not found by full ID, try to find by shortId (first 8 chars)
      if (!info) {
        const shortId = investigationId.split('-')[0];
        console.log(`[Slack] Investigation ${investigationId} not found by full ID, trying shortId ${shortId}`);

        for (const [id, inv] of this.activeInvestigations.entries()) {
          if (id.startsWith(shortId) || (inv as any).shortId === shortId) {
            info = inv;
            resolvedId = id;
            console.log(`[Slack] Found investigation by shortId: ${id}`);
            break;
          }
        }
      }

      if (!info) {
        // Try NATS session lookup in case bot was restarted
        console.log(`[Slack] Investigation ${investigationId} not found in memory, trying NATS lookup...`);
        const session = await this.lookupSession({ sessionId: investigationId });
        if (session) {
          info = reconstructInvestigationInfo(session, investigationId);
          if (info) {
            this.activeInvestigations.set(investigationId, info);
            resolvedId = investigationId;
            console.log(`[Slack] Found investigation ${investigationId} via NATS lookup`);
          }
        }
      }

      if (!info) {
        console.log(`[Slack] Investigation ${investigationId} not found (checked ${this.activeInvestigations.size} investigations)`);
        // List first 5 investigation IDs for debugging
        const ids = Array.from(this.activeInvestigations.keys()).slice(0, 5);
        console.log(`[Slack] Sample investigation IDs: ${ids.join(', ')}`);
        await client.chat.postMessage({
          channel,
          thread_ts: messageTs,
          text: ':x: Investigation session not found. It may have expired.',
        });
        return;
      }

      // Update the button message to show action was taken
      try {
        await client.chat.update({
          channel,
          ts: messageTs,
          text: ':hammer_and_wrench: Creating code change plan...',
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:hammer_and_wrench: *Creating code change plan...*\nRequested by <@${userId}>`,
              },
            },
          ],
        });
      } catch (e) {
        console.log(`[Slack] Failed to update button message: ${e}`);
      }

      // Create a minimal message object for transitionToCodeChange
      const message: SlackIncomingMessage = {
        type: 'message',
        userId: userId || '',
        userName: '',
        channel: info.channel,
        threadTs: info.threadTs,
        messageTs: messageTs || info.threadTs,
        text: 'Create code change plan',
        mentioned: false,
      };

      await this.transitionToCodeChange(investigationId, info, message);
    });

    // Handle "No thanks" button click - dismiss code change prompt
    this.app.action('dismiss_code_change', async ({ ack, body, client }) => {
      await ack();

      const channel = (body as any).channel?.id;
      const messageTs = (body as any).message?.ts;
      const userId = (body as any).user?.id;

      const investigationId = (body as any).actions?.[0]?.value;
      console.log(`[Slack] Code change dismissed by user ${userId} for ${investigationId}`);

      if (investigationId) {
        const info = this.activeInvestigations.get(investigationId);
        if (info) {
          info.proposedFix = undefined;
          this.activeInvestigations.set(investigationId, info);
        }
      }

      // Update the button message to show it was dismissed
      try {
        await client.chat.update({
          channel,
          ts: messageTs,
          text: 'Code change plan dismissed.',
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `_Code change plan dismissed by <@${userId}>. You can continue the investigation or ask again later._`,
              },
            },
          ],
        });
      } catch (e) {
        console.log(`[Slack] Failed to update dismiss message: ${e}`);
      }
    });

    // Handle "Approve & Start" button click for plan approval
    this.app.action('approve_plan', async ({ ack, body, client }) => {
      await ack();

      const action = (body as any).actions[0];
      const coordinatorId = action.value;
      const userId = (body as any).user?.id;
      const channel = (body as any).channel?.id;
      const messageTs = (body as any).message?.ts;

      console.log(`[Slack] Plan approved: ${coordinatorId} by user ${userId}`);

      // Update the button message to show approval
      try {
        await client.chat.update({
          channel,
          ts: messageTs,
          text: ':white_check_mark: Plan approved! Starting implementation...',
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:white_check_mark: *Plan approved by <@${userId}>*\nStarting implementation...`,
              },
            },
          ],
        });
      } catch (e) {
        console.log(`[Slack] Failed to update approval message: ${e}`);
      }

      // Send approval to daemon via NATS (daemon has the actual coordinator session)
      if (!this.nats) {
        console.error('[Slack] NATS not initialized');
        return;
      }

      try {
        const approval: CodeChangeApproval = {
          coordinatorId,
          approved: true,
          slackUserId: userId || '',
          timestamp: new Date().toISOString(),
        };
        await this.nats.publish(Topics.codeChangeApproval(coordinatorId), approval);
        console.log(`[Slack] Published approval for ${coordinatorId}`);
      } catch (e) {
        console.error(`[Slack] Failed to publish approval: ${e}`);
        await client.chat.postMessage({
          channel,
          thread_ts: messageTs,
          text: `:x: Failed to start implementation: ${e}`,
        });
      }
    });

    // Handle "Abort" button click for plan rejection
    this.app.action('reject_plan', async ({ ack, body, client }) => {
      await ack();

      const action = (body as any).actions[0];
      const coordinatorId = action.value;
      const userId = (body as any).user?.id;
      const channel = (body as any).channel?.id;
      const messageTs = (body as any).message?.ts;

      console.log(`[Slack] Plan rejected: ${coordinatorId} by user ${userId}`);

      // Update the button message to show rejection
      try {
        await client.chat.update({
          channel,
          ts: messageTs,
          text: ':x: Plan aborted.',
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:x: *Plan aborted by <@${userId}>*`,
              },
            },
          ],
        });
      } catch (e) {
        console.log(`[Slack] Failed to update rejection message: ${e}`);
      }

      // Publish rejection via NATS to daemon's coordinator
      try {
        const rejection: CodeChangeApproval = {
          coordinatorId,
          approved: false,
          slackUserId: userId || '',
          timestamp: new Date().toISOString(),
        };
        await this.nats!.publish(Topics.codeChangeApproval(coordinatorId), rejection);
        console.log(`[Slack] Published rejection for ${coordinatorId}`);
      } catch (e) {
        console.error(`[Slack] Failed to publish rejection: ${e}`);
      }
    });

    // Handle provider selection button clicks for multi-model comparison
    // Action IDs are in format: select_provider_{provider}
    this.app.action(/^select_provider_/, async ({ ack, body, client }) => {
      await ack();

      const action = (body as any).actions[0];
      const actionId = action.action_id as string;
      const selectedProvider = actionId.replace('select_provider_', '') as CLIProvider;
      const coordinatorId = action.value;
      const userId = (body as any).user?.id;
      const channel = (body as any).channel?.id;
      const messageTs = (body as any).message?.ts;

      console.log(`[Slack] Provider selected: ${selectedProvider} for session ${coordinatorId} by user ${userId}`);

      // Update the button message to show selection
      try {
        await client.chat.update({
          channel,
          ts: messageTs,
          text: `:white_check_mark: Selected implementation from ${selectedProvider}`,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:white_check_mark: *Selected implementation: ${selectedProvider}* (by <@${userId}>)\n\nClosing non-selected PRs...`,
              },
            },
          ],
        });
      } catch (e) {
        console.log(`[Slack] Failed to update selection message: ${e}`);
      }

      // Publish selection to daemon via NATS
      if (!this.nats) {
        console.error('[Slack] NATS not initialized');
        return;
      }

      try {
        const selection: ProviderSelectionRequest = {
          sessionId: coordinatorId,
          selectedProvider,
          slackUserId: userId || '',
          timestamp: new Date().toISOString(),
        };
        await this.nats.publish(Topics.codeChangeSelection(coordinatorId), selection);
        console.log(`[Slack] Published provider selection for ${coordinatorId}`);
      } catch (e) {
        console.error(`[Slack] Failed to publish selection: ${e}`);
        await client.chat.postMessage({
          channel,
          thread_ts: messageTs,
          text: `:x: Failed to process selection: ${e}`,
        });
      }
    });

    // Handle "Reveal to User" for flagged responses
    this.app.action('reveal_flagged_response', async ({ ack, body, client }) => {
      await ack();

      const action = (body as any).actions[0];
      const investigationId = action.value;
      const adminUserId = (body as any).user?.id;
      const adminChannel = (body as any).channel?.id;
      const adminMessageTs = (body as any).message?.ts;

      const flagged = this.pendingFlaggedResponses.get(investigationId);
      if (!flagged) {
        console.warn(`[Slack] No pending flagged response for ${investigationId}`);
        return;
      }

      console.log(`[Slack] Admin ${adminUserId} revealed flagged response for ${investigationId} (${flagged.response.length} chars)`);

      const formattedResult = this.guard.processOutputForSlack(flagged.response);

      // Post a short header, then the full response in a separate message
      // (matching the normal non-flagged posting path)
      await client.chat.postMessage({
        channel: flagged.channel,
        thread_ts: flagged.threadTs,
        text: `:unlock: *Response released by admin <@${adminUserId}>*`,
      });

      // Slack text field supports ~40k chars but very long messages can render
      // inconsistently — chunk into ~3500 char segments at line boundaries
      const MAX_CHUNK = 3500;
      if (formattedResult.length <= MAX_CHUNK) {
        await client.chat.postMessage({
          channel: flagged.channel,
          thread_ts: flagged.threadTs,
          text: formattedResult,
        });
      } else {
        const lines = formattedResult.split('\n');
        let chunk = '';
        for (const line of lines) {
          if (chunk.length + line.length + 1 > MAX_CHUNK && chunk.length > 0) {
            await client.chat.postMessage({
              channel: flagged.channel,
              thread_ts: flagged.threadTs,
              text: chunk,
            });
            chunk = '';
          }
          chunk += (chunk ? '\n' : '') + line;
        }
        if (chunk) {
          await client.chat.postMessage({
            channel: flagged.channel,
            thread_ts: flagged.threadTs,
            text: chunk,
          });
        }
      }

      // Update admin message — keep it visible, just remove buttons and mark as revealed
      try {
        await client.chat.update({
          channel: adminChannel,
          ts: adminMessageTs,
          text: `:white_check_mark: Response revealed by <@${adminUserId}>`,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:white_check_mark: *Response revealed* by <@${adminUserId}> — Session \`${flagged.investigationId.substring(0, 8)}\`\n*Guard reason:* ${flagged.reason}`,
              },
            },
          ],
        });
      } catch (e) {
        console.log(`[Slack] Failed to update admin message: ${e}`);
      }

      this.pendingFlaggedResponses.delete(investigationId);
    });

    // Handle "Confirm Block" for flagged responses
    this.app.action('confirm_block_response', async ({ ack, body, client }) => {
      await ack();

      const action = (body as any).actions[0];
      const investigationId = action.value;
      const adminUserId = (body as any).user?.id;
      const adminChannel = (body as any).channel?.id;
      const adminMessageTs = (body as any).message?.ts;

      const flagged = this.pendingFlaggedResponses.get(investigationId);
      if (!flagged) {
        console.warn(`[Slack] No pending flagged response for ${investigationId}`);
        return;
      }

      console.log(`[Slack] Admin ${adminUserId} confirmed block for ${investigationId}`);

      // Update admin message — keep it visible, remove buttons, mark as blocked
      try {
        await client.chat.update({
          channel: adminChannel,
          ts: adminMessageTs,
          text: `:no_entry: Response blocked by <@${adminUserId}>`,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:no_entry: *Response blocked* by <@${adminUserId}> — Session \`${flagged.investigationId.substring(0, 8)}\`\n*Guard reason:* ${flagged.reason}`,
              },
            },
          ],
        });
      } catch (e) {
        console.log(`[Slack] Failed to update admin message: ${e}`);
      }

      this.pendingFlaggedResponses.delete(investigationId);
    });

    // Handle "Release & Process" for blocked queries
    this.app.action('release_blocked_query', async ({ ack, body, client }) => {
      await ack();

      const action = (body as any).actions[0];
      const blockId = action.value;
      const adminUserId = (body as any).user?.id;
      const adminChannel = (body as any).channel?.id;
      const adminMessageTs = (body as any).message?.ts;

      const blocked = this.pendingBlockedQueries.get(blockId);
      if (!blocked) {
        console.warn(`[Slack] No pending blocked query for ${blockId}`);
        return;
      }

      console.log(`[Slack] Admin ${adminUserId} released blocked query ${blockId}`);

      // Notify the user that their query was released
      try {
        await client.chat.postMessage({
          channel: blocked.channel,
          thread_ts: blocked.threadTs || undefined,
          text: `:unlock: *Query released by admin <@${adminUserId}>* — processing now...`,
        });
      } catch (e) {
        console.error(`[Slack] Failed to notify user of released query: ${e}`);
      }

      // Update admin message to show released
      try {
        await client.chat.update({
          channel: adminChannel,
          ts: adminMessageTs,
          text: `:white_check_mark: Query released by <@${adminUserId}>`,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:white_check_mark: *Query released* by <@${adminUserId}>\n*Query:* ${blocked.prompt.substring(0, 200)}`,
              },
            },
          ],
        });
      } catch (e) {
        console.log(`[Slack] Failed to update admin message: ${e}`);
      }

      this.pendingBlockedQueries.delete(blockId);

      // Re-run the investigation, skipping guard checks (admin already reviewed)
      await this.startInvestigation({
        userId: blocked.userId,
        userName: blocked.userName,
        channel: blocked.channel,
        threadTs: blocked.threadTs,
        app: blocked.app,
        prompt: blocked.prompt,
        context: blocked.context,
        files: blocked.files,
        threadContext: blocked.threadContext,
        messageTs: blocked.messageTs,
        userEmail: blocked.userEmail,
        options: { skipGuard: true, adminReleased: true },
      });
    });

    // Handle "Confirm Block" for blocked queries
    this.app.action('confirm_block_query', async ({ ack, body, client }) => {
      await ack();

      const action = (body as any).actions[0];
      const blockId = action.value;
      const adminUserId = (body as any).user?.id;
      const adminChannel = (body as any).channel?.id;
      const adminMessageTs = (body as any).message?.ts;

      const blocked = this.pendingBlockedQueries.get(blockId);
      if (!blocked) {
        console.warn(`[Slack] No pending blocked query for ${blockId}`);
        return;
      }

      console.log(`[Slack] Admin ${adminUserId} confirmed block for query ${blockId}`);

      // Let the user know it was confirmed blocked
      try {
        await client.chat.postMessage({
          channel: blocked.channel,
          thread_ts: blocked.threadTs || undefined,
          text: `:no_entry: Your request was reviewed and blocked by an admin.`,
        });
      } catch (e) {
        console.error(`[Slack] Failed to notify user of confirmed block: ${e}`);
      }

      // Update admin message
      try {
        await client.chat.update({
          channel: adminChannel,
          ts: adminMessageTs,
          text: `:no_entry: Query blocked by <@${adminUserId}>`,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:no_entry: *Query blocked* by <@${adminUserId}>\n*Query:* ${blocked.prompt.substring(0, 200)}`,
              },
            },
          ],
        });
      } catch (e) {
        console.log(`[Slack] Failed to update admin message: ${e}`);
      }

      this.pendingBlockedQueries.delete(blockId);
    });

    // Handle shortcut to start investigation
    this.app.shortcut('investigate', async ({ ack, shortcut, client }) => {
      await ack();

      // Open modal to gather investigation details
      await client.views.open({
        trigger_id: (shortcut as any).trigger_id,
        view: this.buildInvestigationModal(),
      });
    });

    // Handle modal submission
    this.app.view('investigation_modal', async ({ ack, body, view, client }) => {
      await ack();

      const values = view.state.values;
      const app = values.app_select?.app_choice?.selected_option?.value || 'all';
      const prompt = values.prompt_input?.prompt?.value || '';
      const context = values.context_input?.context?.value || '';

      await this.startInvestigation({
        userId: body.user.id,
        userName: body.user.name || body.user.id,
        channel: (body as any).response_url ? '' : body.user.id,
        threadTs: '',
        app: app as any,
        prompt,
        context: context ? { additionalInfo: context } : undefined,
      });
    });
  }

  /**
   * Check if a user is authorized to use agent0.
   * Two independent, configurable gates:
   * 1. Email domain — user must have an allowed email domain (ALLOWED_EMAIL_DOMAINS, default: fanatics.live,collectfanatics.com). Set to "*" to disable.
   * 2. RBAC role — user must have the configured base role (AUTH_REQUIRE_ROLE=true, default). Set AUTH_REQUIRE_ROLE=false to disable.
   *
   * Legacy channel check is still supported via AGENT0_AUTHORIZATION_CHANNEL_ID
   * but is disabled when AUTH_REQUIRE_ROLE=true (the default).
   */
  private async authorizeChannelAccess(userId: string): Promise<{ authorized: boolean; reason?: string; displayName?: string; email?: string }> {
    try {
      const userInfo = await this.app.client.users.info({ user: userId });
      const email = userInfo.user?.profile?.email;
      const displayName = userInfo.user?.profile?.display_name
        || userInfo.user?.profile?.real_name
        || userInfo.user?.real_name
        || userId;

      // Gate 1: Email domain verification
      const { allowedEmailDomains } = rbacConfig;
      const emailCheckEnabled = allowedEmailDomains.length > 0 && allowedEmailDomains[0] !== '*';

      if (emailCheckEnabled) {
        if (!email) {
          console.log(`[Slack] User ${userId} has no email in profile`);
          return { authorized: false, reason: 'No email found in Slack profile' };
        }
        const emailDomain = email.split('@')[1]?.toLowerCase();
        if (!allowedEmailDomains.includes(emailDomain)) {
          console.log(`[Slack] User ${userId} email domain not allowed: ${emailDomain}`);
          return { authorized: false, reason: 'Email domain not authorized' };
        }
      }

      // Gate 2: RBAC role check — must have the configured base role
      if (rbacConfig.requireRole) {
        const { baseRole } = rbacConfig;
        const roleResolution = await this.roleResolver.resolveUserRoles(userId);
        if (!roleResolution.roles.includes(baseRole)) {
          console.log(`[Slack] User ${userId} missing required base role '${baseRole}' (has: [${roleResolution.roles.join(',')}]) — access denied`);
          return { authorized: false, reason: `User must be a member of the ${rbacConfig.groupPrefix}${baseRole} group to use agent0` };
        }
      } else {
        // Legacy fallback: channel membership check
        const requiredChannel = process.env.AGENT0_AUTHORIZATION_CHANNEL_ID;
        const channelAuthDisabled = process.env.AGENT0_CHANNEL_AUTH_DISABLED === 'true';
        if (requiredChannel && !channelAuthDisabled) {
          const members = await this.app.client.conversations.members({ channel: requiredChannel });
          if (!(members.members as string[]).includes(userId)) {
            return { authorized: false, reason: `User must be a member of <#${requiredChannel}> to use agent0` };
          }
        }
      }

      return { authorized: true, displayName, email };
    } catch (error) {
      console.error(`[Slack] Authorization check failed: ${error}`);
      return { authorized: false, reason: 'Authorization check failed' };
    }
  }

  private async handleMessage(message: SlackIncomingMessage): Promise<void> {
    // Authorization check - silently ignore unauthorized users
    const authCheck = await this.authorizeChannelAccess(message.userId);
    if (!authCheck.authorized) {
      console.log(`[Slack] Ignoring message from unauthorized user ${message.userId}: ${authCheck.reason}`);
      return;
    }

    // Propagate resolved user identity from the auth check
    if (authCheck.displayName) message.userName = authCheck.displayName;
    if (authCheck.email) message.userEmail = authCheck.email;

    // Parse once for early intents (e.g. benchmark, admin – bypasses daemon and relevance checks)
    const parsed = this.commandParser.parse(message.text);

    if (parsed.intent.type === 'admin_set_figma_token') {
      await this.handleSetFigmaToken(message, parsed.intent.payload);
      return;
    }

    if (parsed.intent.type === 'ollama_benchmark') {
      await this.handleOllamaBenchmark(message, parsed.intent.runs, parsed.intent.model);
      return;
    }

    // Queue messages if daemon is not ready (will be processed when daemon announces ready)
    if (!this.daemonReady) {
      console.log(`[Slack] Daemon not ready, queueing message from ${message.userId}`);
      this.messageQueue.push(message);
      return;
    }

    // Wait for Ollama warmup if not ready (poll every 2s, timeout after 5 minutes)
    if (!this.ollamaWarmedUp) {
      console.log(`[Slack] Waiting for Ollama warmup...`);
      const waitStart = Date.now();
      const maxWaitMs = 300000; // 5 minutes

      while (!this.ollamaWarmedUp && (Date.now() - waitStart) < maxWaitMs) {
        await new Promise(resolve => setTimeout(resolve, 2000)); // Poll every 2s
      }

      if (!this.ollamaWarmedUp) {
        const warmupError = this.guard.getWarmupError();
        console.log(`[Slack] Ollama warmup timed out after ${maxWaitMs / 1000}s (error: ${warmupError})`);

        let errorMessage: string;
        if (warmupError === 'not_running') {
          errorMessage = ':x: Ollama is not running. Please start Ollama with `ollama serve` and try again.';
        } else {
          errorMessage = ':warning: Sorry, I\'m still loading models into memory and it\'s taking longer than expected. Please try again in a few minutes.';
        }

        await this.app.client.chat.postMessage({
          channel: message.channel,
          thread_ts: message.threadTs || message.messageTs,
          text: errorMessage,
        });
        return;
      }
      console.log(`[Slack] Ollama warmup complete, processing request`);
    }

    // Unified session lookup via NATS (works for both investigations and child agents)
    if (message.threadTs) {
      const session = await this.lookupSession({ threadTs: message.threadTs });
      if (session) {
        await this.handleUnifiedSessionFollowup(session, message);
        return;
      }
    }

    // Fallback: Check local state for investigations (for sessions created before NATS lookup)
    const existingInvestigation = this.findInvestigationByThread(
      message.channel,
      message.threadTs
    );

    if (existingInvestigation) {
      // Look up full session info for unified handling
      const session = await this.lookupSession({ sessionId: existingInvestigation });
      if (session) {
        await this.handleUnifiedSessionFollowup(session, message);
      } else {
        // Fallback to old handler if session not found in daemon
        await this.handleFollowup(existingInvestigation, message);
      }
      return;
    }

    // Check if this is a response to a pending clarification
    if (message.threadTs) {
      const pendingKey = `${message.channel}:${message.threadTs}`;
      const pending = this.pendingClarifications.get(pendingKey);
      if (pending) {
        console.log(`[Slack] Found pending clarification for thread ${message.threadTs}`);
        // Combine original prompt with clarification response
        const combinedPrompt = `${pending.originalPrompt}\n\nClarification: ${message.text}`;
        this.pendingClarifications.delete(pendingKey);
        // Start investigation with combined prompt (include thread context for additional info)
        await this.startInvestigation({
          userId: message.userId,
          userName: message.userName,
          channel: message.channel,
          threadTs: message.threadTs,
          app: 'all',
          prompt: combinedPrompt,
          context: pending.classification.context,
          threadContext: message.threadContext,
          messageTs: message.messageTs,
          userEmail: message.userEmail,
        });
        return;
      }
    }

    switch (parsed.intent.type) {
      case 'resume':
        await this.handleResume(message, parsed.intent.sessionId);
        break;

      case 'botnet':
        await this.handleBotnetCommand(message, parsed.intent);
        break;

      case 'status':
        await this.handleStatusRequest(message);
        break;

      case 'help':
        await this.sendHelp(message.channel, message.threadTs);
        break;

      case 'list_skills':
        await this.handleListSkills(message);
        break;

      case 'validate_skills':
        await this.handleValidateSkills(message, parsed.intent.skillName);
        break;

      case 'test_skills':
        await this.handleTestSkills(message, parsed.intent.skillName);
        break;

      case 'investigate':
      case 'unknown':
      default:
        // For all investigation-type queries (including 'unknown'),
        // let LLM classification decide if it's supported
        await this.startInvestigation({
          userId: message.userId,
          userName: message.userName,
          channel: message.channel,
          threadTs: message.threadTs,
          app: parsed.intent.type === 'investigate' ? parsed.intent.app : 'all',
          prompt: parsed.intent.type === 'investigate' ? parsed.intent.prompt : parsed.rawText,
          context: parsed.intent.type === 'investigate' ? parsed.intent.context : undefined,
          files: message.files,
          threadContext: message.threadContext,
          messageTs: message.messageTs,
          userEmail: message.userEmail,
        });
        break;
    }
  }

  private async askForContext(
    message: SlackIncomingMessage,
    parsed: ParsedCommand,
    missing: string[]
  ): Promise<void> {
    const blocks = this.contextGatherer.buildContextBlocks(parsed, missing);

    const result = await this.app.client.chat.postMessage({
      channel: message.channel,
      thread_ts: message.threadTs,
      blocks,
      text: 'I need a bit more information to investigate...',
    });

    // Store state using the posted message's ts as the key
    const messageTs = result.ts || message.threadTs || message.messageTs;
    if (messageTs) {
      const app = parsed.intent.type === 'investigate' ? parsed.intent.app : undefined;
      const prompt = parsed.intent.type === 'investigate' ? parsed.intent.prompt : parsed.rawText;
      this.contextGatherer.createState(messageTs, prompt, app);
    }
  }

  private async handleContextResponse(
    body: any,
    actionId: string,
    value: string
  ): Promise<void> {
    // Extract the field name from action ID (e.g., "context_app" -> "app")
    const field = actionId.replace('context_', '');
    const channel = body.channel?.id || body.container?.channel_id;
    // Use message.ts (the bot's message ts) as the state key, matching how we stored it
    const messageTs = body.message?.ts;
    const threadTs = body.message?.thread_ts || messageTs;
    const userId = body.user.id;

    // Update the context gatherer state (use messageTs as key, matching how we stored it)
    this.contextGatherer.addResponse(messageTs, field, value);

    // Check if we have enough context now
    const state = this.contextGatherer.getState(messageTs);
    if (state && this.contextGatherer.isComplete(state)) {
      // Start the investigation
      await this.startInvestigation({
        userId,
        userName: body.user.name || userId,
        channel,
        threadTs,
        app: state.app!,
        prompt: state.prompt!,
        context: state.context,
      });

      // Clean up state
      this.contextGatherer.clearState(messageTs);
    } else if (state) {
      // Update the message to show progress
      await this.app.client.chat.update({
        channel,
        ts: body.message.ts,
        blocks: this.contextGatherer.buildProgressBlocks(state),
        text: 'Gathering context...',
      });
    } else {
      console.error('[Slack] No state found for messageTs:', messageTs);
    }
  }

  private async startInvestigation(params: {
    userId: string;
    userName: string;
    channel: string;
    threadTs?: string;
    app: any;
    prompt: string;
    context?: any;
    files?: SlackFile[];
    threadContext?: ThreadMessage[];
    messageTs?: string;
    userEmail?: string;
    options?: { skipGuard?: boolean; adminReleased?: boolean };
  }): Promise<void> {
    const { userId, userName, channel, threadTs, app, prompt, context, files, threadContext, messageTs, userEmail, options } = params;
    if (!this.nats) {
      console.error('[Slack] NATS not connected');
      return;
    }

    // Resolve <@USERID> mentions to display names so Claude sees human-readable text
    const resolvedPrompt = await this.resolveSlackMentions(prompt);

    // Build full prompt with thread context, files, etc.
    const threadContextSection = await this.buildThreadContextSection(threadContext || []);
    const fileSection = this.buildFilePromptSection(files || []);
    const fullPrompt = threadContextSection + resolvedPrompt + fileSection;

    let classification: QueryClassification = { supported: true, type: 'other' };

    if (!options?.skipGuard) {
      // Step 1: Security check - block prompt injection and policy violations
      const guardResult = await this.guard.validateInput(fullPrompt, userId);
      if (!guardResult.safe) {
        console.log(`[Slack] Request blocked by guard: ${guardResult.reason}`);
        await this.app.client.chat.postMessage({
          channel,
          thread_ts: threadTs || undefined,
          text: `:warning: Request flagged for review and is pending admin approval.\n> ${guardResult.reason}`,
        });

        await this.postBlockedQueryToAdmin({
          channel, threadTs, userId, userName, prompt, app, context, files, threadContext, messageTs, userEmail,
          reason: guardResult.reason || 'Security policy violation',
          blockedAt: new Date().toISOString(),
          blockedBy: 'security',
        });
        return;
      }

      // Step 2: Query classification - check if this is something Agent0 can handle
      classification = await this.guard.classifyQuery(resolvedPrompt);
      if (!classification.supported) {
        console.log(`[Slack] Query not supported: ${classification.reason}`);
        await this.app.client.chat.postMessage({
          channel,
          thread_ts: threadTs || undefined,
          text: `:warning: Request flagged for review and is pending admin approval.\n> ${classification.reason}`,
        });

        await this.postBlockedQueryToAdmin({
          channel, threadTs, userId, userName, prompt, app, context, files, threadContext, messageTs, userEmail,
          reason: classification.reason || 'Query not supported',
          blockedAt: new Date().toISOString(),
          blockedBy: 'classification',
        });
        return;
      }
    }

    // Step 3: Check if clarification is needed
    if (classification.needsClarification) {
      console.log(`[Slack] Query needs clarification: ${classification.clarificationPrompt}`);
      const clarificationResult = await this.app.client.chat.postMessage({
        channel,
        thread_ts: threadTs || undefined,
        text: `:thinking_face: I need a bit more info to help you.\n> ${classification.clarificationPrompt}\n\nPlease reply with more details and I'll get started.`,
      });

      const clarificationThreadTs = threadTs || clarificationResult.ts!;
      const pendingKey = `${channel}:${clarificationThreadTs}`;
      this.pendingClarifications.set(pendingKey, {
        originalPrompt: resolvedPrompt,
        classification,
        channel,
        threadTs: clarificationThreadTs,
        userId,
        createdAt: new Date(),
      });
      console.log(`[Slack] Stored pending clarification: ${pendingKey}`);
      return;
    }

    // Command parser keyword detection is deterministic — trust it over LLM classification
    // when it detects a specific app. Fall back to classifier, then 'all'.
    const effectiveApp = (app && app !== 'all')
      ? app
      : (classification.repo && classification.repo !== 'unclear')
        ? classification.repo as AppContext
        : 'all';
    const effectiveContext = {
      ...context,
      ...classification.context,
    };

    // Log the extracted classification for debugging
    console.log(`[Slack] Query classified: type=${classification.type}, domain=${classification.domain}, repo=${effectiveApp}`);
    if (classification.context) {
      console.log(`[Slack] Extracted context:`, classification.context);
    }

    // NOTE: We intentionally do NOT route code_change type directly here.
    // The first message should ALWAYS start an investigation, even if it sounds like a code change request.
    // Code change mode is only triggered:
    // 1. As a follow-up after investigation proposes a fix (via handleFollowup keywords or LLM classification)
    // 2. Via explicit "Switch to code change" button click
    // This ensures Claude investigates the issue first before proposing/implementing fixes.

    const investigationId = uuidv4();

    // Post initial message with investigation ID for reference
    const shortId = investigationId.split('-')[0];
    const domainLabel = classification.domain && classification.domain !== 'unclear'
      ? ` (${classification.domain})`
      : '';
    const initialResult = await this.app.client.chat.postMessage({
      channel,
      thread_ts: threadTs || undefined,
      text: `:mag: Starting investigation...\n*Repo:* ${effectiveApp}${domainLabel}\n*Session:* \`${shortId}\``,
    });

    // Use the original message ts as thread parent (not the bot's reply ts)
    // When user replies in thread, their thread_ts will match this
    const threadParentTs = threadTs || initialResult.ts!;

    // Post a separate status message that will be updated with progress
    const statusResult = await this.app.client.chat.postMessage({
      channel,
      thread_ts: threadParentTs,
      text: `:hourglass_flowing_sand: Working...`,
    });

    // Post a progress message that will accumulate Claude's output
    const progressResult = await this.app.client.chat.postMessage({
      channel,
      thread_ts: threadParentTs,
      text: `:brain: _Thinking..._`,
    });

    // Track this investigation (with full context for pattern recognition)
    this.activeInvestigations.set(investigationId, {
      threadTs: threadParentTs,
      channel,
      shortId,
      createdAt: new Date().toISOString(),
      app: effectiveApp,
      prompt: fullPrompt,
      statusMessageTs: statusResult.ts!,  // Track the status message for updates
      progressMessageTs: progressResult.ts!,  // Track the progress message for continuous updates
      textBuffer: '',  // Initialize empty buffer for accumulating text
      lastSentMessageTs: messageTs,  // Track for thread context deduplication
    });
    console.log(`[Slack] Stored investigation in memory: key="${investigationId}" (total=${this.activeInvestigations.size})`);
    // NOTE: No saveState() - daemon writes persistent metadata when investigation completes

    // Resolve RBAC roles for the requesting user
    let roles: string[] | undefined;
    try {
      const roleResolution = await this.roleResolver.resolveUserRoles(userId);
      roles = roleResolution.roles;
      console.log(`[Slack] RBAC: resolved roles for ${userName}: [${roles.join(',')}]`);
    } catch (err) {
      console.warn(`[Slack] RBAC: failed to resolve roles for ${userId}, proceeding without roles:`, err);
    }

    // Send investigation request via NATS
    const request: InvestigationRequest = {
      id: investigationId,
      botId: BOT_ID,
      slackUserId: userId,
      slackUserName: userName,
      slackUserEmail: userEmail,
      slackChannel: channel,
      slackThreadTs: threadParentTs,
      app: effectiveApp,
      prompt: fullPrompt,
      context: Object.keys(effectiveContext).length > 0 ? effectiveContext : undefined,
      createdAt: new Date().toISOString(),
      ...(options?.adminReleased ? { adminReleased: true } : {}),
      ...(roles?.length ? { roles } : {}),
    };

    await this.nats.publish(Topics.investigationRequest(), request);

    console.log(`[Slack] Started investigation ${investigationId}`);
  }

  /**
   * Post a blocked query to the admin channel for review with Release/Block buttons.
   * Similar to the flagged response flow but for pre-Claude blocking.
   */
  private async postBlockedQueryToAdmin(blocked: BlockedQuery): Promise<void> {
    if (!this.config.adminChannelId) {
      console.log('[Slack] No admin channel configured, blocked query cannot be forwarded for review');
      return;
    }

    const blockId = `blocked-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    this.pendingBlockedQueries.set(blockId, blocked);

    const blockedByLabel = blocked.blockedBy === 'security' ? ':shield: Security Guard' : ':mag: Classification';

    try {
      await this.app.client.chat.postMessage({
        channel: this.config.adminChannelId,
        text: `:no_entry_sign: *Blocked Query* — ${blockedByLabel}`,
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `:no_entry_sign: *Blocked Query*\n*Blocked by:* ${blockedByLabel}\n*Reason:* ${blocked.reason}\n*User:* <@${blocked.userId}>\n*Channel:* <#${blocked.channel}>`,
            },
          },
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `*Query:*\n>${blocked.prompt.substring(0, 500)}`,
            },
          },
          { type: 'divider' },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                text: { type: 'plain_text', text: 'Release & Process', emoji: true },
                style: 'primary',
                action_id: 'release_blocked_query',
                value: blockId,
              },
              {
                type: 'button',
                text: { type: 'plain_text', text: 'Confirm Block', emoji: true },
                style: 'danger',
                action_id: 'confirm_block_query',
                value: blockId,
              },
            ],
          },
        ],
      });

      console.log(`[Slack] Posted blocked query to admin channel for review: ${blockId}`);
    } catch (e) {
      console.error(`[Slack] Failed to post blocked query to admin channel: ${e}`);
    }
  }

  /**
   * Unified followup handler for both investigations and child agents
   * Posts "Following up..." message, routes to daemon, handles response uniformly
   */
  private async handleUnifiedSessionFollowup(
    session: SessionLookupResponse,
    message: SlackIncomingMessage
  ): Promise<void> {
    if (!this.nats) return;

    const isCodingSession = session.type === 'coding';
    const sessionId = session.sessionId!;
    const repo = session.repo;
    const channel = message.channel;
    const threadTs = message.threadTs!;

    console.log(`[Slack] Unified followup for ${session.type}: ${sessionId}${repo ? `/${repo}` : ''}`);

    // For coding sessions, ensure we have thread tracking
    if (isCodingSession && session.slackThreadTs) {
      const threadKey = `${session.parentSessionId}:${session.repo}`;
      if (!this.childAgentThreads.has(threadKey)) {
        console.log(`[Slack] Reconstructing childAgentThreads for ${threadKey}`);
        const threadInfo: ChildAgentThread = {
          coordinatorId: session.parentSessionId!,  // Legacy field name kept for compatibility
          repo: session.repo!,
          codingChannelThreadTs: session.slackThreadTs,
          originalChannel: session.originalChannel || channel,
          originalThreadTs: session.originalThreadTs || '',
          linkPosted: session.linkPosted ?? true,
        };
        this.childAgentThreads.set(threadKey, threadInfo);
        this.childAgentThreadsByThread.set(session.slackThreadTs, {
          coordinatorId: session.parentSessionId!,  // Legacy field name
          repo: session.repo!,
        });
      }
    }

    // For investigations, ensure we have local tracking
    if (!isCodingSession && !this.activeInvestigations.has(sessionId)) {
      console.log(`[Slack] Reconstructing investigation info for ${sessionId}`);
      const reconstructed = reconstructInvestigationInfo(session, sessionId);
      if (reconstructed) {
        this.activeInvestigations.set(sessionId, reconstructed);
      }
    }

    // For investigations, check for code change keywords before forwarding to Claude
    if (!isCodingSession) {
      const info = this.activeInvestigations.get(sessionId);
      if (info) {
        const alreadyInCodeChange = ['ready_to_implement', 'implementing', 'code_change_completed']
          .includes(info.planningState || '');
        if (!alreadyInCodeChange) {
          const lowerText = message.text.toLowerCase();
          const codeChangeKeywords = [
            'fix it', 'fix this', 'do it', 'go ahead', 'implement it', 'implement this',
            'implement the change', 'implement the fix', 'implement that',
            'make the change', 'make the changes', 'make the code change', 'make the code changes',
            'make the fix', 'make that change',
            'apply the fix', 'apply the change', 'apply that',
            'raise a pr', 'raise the pr', 'create a pr', 'create the pr', 'open a pr',
            'raise a pull request', 'create a pull request', 'open a pull request',
            'submit a pr', 'make a pr', 'can you pr',
            'proceed', 'yes fix', 'yes do it', 'ok fix', 'ok do it', 'please fix',
            'go fix', 'lets fix', "let's fix", 'can you fix', 'pls fix',
            'code fix', 'the fix', 'help me fix', 'help with the fix', 'help with fix',
            'make fix', 'create fix', 'write fix', 'write the fix',
            'switch to code change', 'switch mode', 'code change mode',
          ];
          const hasFix = lowerText.includes('fix');
          const hasPlease = lowerText.includes('please');
          const hasImplement = lowerText.includes('implement');
          const hasChange = lowerText.includes('change');
          const hasCodeChangeKeyword = codeChangeKeywords.some(kw => lowerText.includes(kw))
            || (hasFix && hasPlease)
            || (hasImplement && hasChange);

          if (hasCodeChangeKeyword) {
            console.log(`[Slack] Code change keyword detected in unified followup: "${message.text.substring(0, 50)}"`);
            if (!info.proposedFix && info.result) {
              info.proposedFix = 'Code change requested based on investigation findings';
            }
            await this.transitionToCodeChange(sessionId, info, message);
            return;
          }
        }
      }
    }

    // Post "Following up..." message
    const followupMsg = await this.app.client.chat.postMessage({
      channel,
      thread_ts: threadTs,
      text: `:hourglass_flowing_sand: Following up...`,
    });

    // For investigations, also post "Thinking..." message for streaming progress
    let progressMsgTs: string | undefined;
    if (!isCodingSession) {
      const progressMsg = await this.app.client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: `:brain: _Thinking..._`,
      });
      progressMsgTs = progressMsg.ts;
    }

    // Track followup message for later editing to "Followup complete"
    const followupKey = isCodingSession ? `${session.parentSessionId}:${session.repo}` : sessionId;
    if (followupMsg.ts) {
      this.childAgentFollowupMessages.set(followupKey, followupMsg.ts);
    }

    // Update local investigation info with new message ts
    if (!isCodingSession) {
      const info = this.activeInvestigations.get(sessionId);
      if (info) {
        const updatedInfo = {
          ...info,
          statusMessageTs: followupMsg.ts!,
          progressMessageTs: progressMsgTs,
          lastStatus: undefined,
          textBuffer: '',
          isFollowup: true,  // Mark this as a followup for completion message
          codeChangeButtonPosted: false,  // Reset so completion handling runs again
        };
        this.activeInvestigations.set(sessionId, updatedInfo);
      }
    }

    // Strip bot mention and resolve all <@USERID> mentions to display names
    const cleanedText = this.botSlackUserId
      ? message.text.replace(new RegExp(`<@${this.botSlackUserId}>`, 'g'), '').trim()
      : message.text;
    const resolvedText = await this.resolveSlackMentions(cleanedText);

    // Build prompt with thread context for intermediate messages
    const threadContextSection = await this.buildThreadContextSection(message.threadContext || []);
    const promptWithContext = threadContextSection + resolvedText;

    // Resolve RBAC roles for the followup user
    let followupRoles: string[] | undefined;
    try {
      const roleResolution = await this.roleResolver.resolveUserRoles(message.userId);
      followupRoles = roleResolution.roles;
    } catch (err) {
      console.warn(`[Slack] RBAC: failed to resolve followup roles for ${message.userId}:`, err);
    }

    // Route to appropriate daemon handler based on session type
    if (isCodingSession) {
      // Coding session: use unified session followup topic with the coding session's own ID
      await this.nats.publish(Topics.sessionFollowup(sessionId), {
        sessionId,
        text: promptWithContext,
        userId: message.userId,
        repo: session.repo,
        roles: followupRoles,
      });
    } else {
      // Investigation: use investigationFollowup topic
      await this.nats.publish(Topics.investigationFollowup(sessionId), {
        id: sessionId,
        botId: BOT_ID,
        prompt: promptWithContext,
        slackUserId: message.userId,
        slackUserName: message.userName,
        slackUserEmail: message.userEmail,
        slackChannel: channel,
        slackThreadTs: threadTs,
        timestamp: new Date().toISOString(),
        roles: followupRoles,
      });

      // Track last sent message timestamp for deduplication
      const info = this.activeInvestigations.get(sessionId);
      if (info) {
        this.activeInvestigations.set(sessionId, {
          ...info,
          lastSentMessageTs: message.messageTs,
        });
      }
    }

    console.log(`[Slack] Sent unified followup for ${sessionId}`);
  }

  private async handleFollowup(
    investigationId: string,
    message: SlackIncomingMessage
  ): Promise<void> {
    if (!this.nats) return;

    const info = this.activeInvestigations.get(investigationId);
    if (!info) return;

    // Resolve <@USERID> mentions and build full prompt
    const resolvedText = await this.resolveSlackMentions(message.text);
    const threadContextSection = await this.buildThreadContextSection(message.threadContext || []);
    const fileSection = this.buildFilePromptSection(message.files || []);
    const fullFollowupText = threadContextSection + resolvedText + fileSection;

    // Input validation for follow-up
    const guardResult = await this.guard.validateInput(fullFollowupText, message.userId);
    if (!guardResult.safe) {
      console.log(`[Slack] Follow-up blocked by guard: ${guardResult.reason}`);
      await this.app.client.chat.postMessage({
        channel: info.channel,
        thread_ts: info.threadTs,
        text: `:no_entry: Request blocked for security reasons.\n> ${guardResult.reason}`,
      });
      return;
    }

    // Check if code change is already in progress or completed - don't start another one
    if (info.planningState === 'implementing' ||
        info.planningState === 'code_change_completed' ||
        info.planningState === 'ready_to_implement') {
      console.log(`[Slack] Skipping code change transition check - already in state: ${info.planningState}`);
      // Just pass the follow-up to Claude for handling (e.g., closing PR, marking ticket invalid)
      const statusResult = await this.app.client.chat.postMessage({
        channel: info.channel,
        thread_ts: info.threadTs,
        text: `:hourglass_flowing_sand: Following up...`,
      });

      const progressResult = await this.app.client.chat.postMessage({
        channel: info.channel,
        thread_ts: info.threadTs,
        text: `:brain: _Thinking..._`,
      });

      const updatedInfo = {
        ...info,
        statusMessageTs: statusResult.ts!,
        progressMessageTs: progressResult.ts!,
        lastStatus: undefined,
        textBuffer: '',
        codeChangeButtonPosted: false,
        lastTextChunk: undefined,
      };
      this.activeInvestigations.set(investigationId, updatedInfo);
      // NOTE: Transient UI state - no persistence needed

      await this.nats.publish(Topics.investigationFollowup(investigationId), {
        id: investigationId,
        botId: BOT_ID,
        prompt: fullFollowupText,
        slackUserId: message.userId,
        slackUserName: message.userName,
        slackUserEmail: message.userEmail,
        slackChannel: info.channel,
        slackThreadTs: message.threadTs || message.messageTs,
        timestamp: new Date().toISOString(),
      });

      // Track last sent message timestamp for deduplication
      this.activeInvestigations.set(investigationId, {
        ...this.activeInvestigations.get(investigationId)!,
        lastSentMessageTs: message.messageTs,
      });

      console.log(`[Slack] Sent follow-up for investigation ${investigationId} (code change already ${info.planningState})`);
      return;
    }

    // Quick keyword check for common code change triggers (faster than LLM, more reliable)
    const lowerText = message.text.toLowerCase();
    // Check for phrases that indicate user wants a code change
    const codeChangeKeywords = [
      'fix it', 'fix this', 'do it', 'go ahead', 'implement it', 'implement this',
      'implement the change', 'implement the fix', 'implement that',
      'make the change', 'make the changes', 'make the code change', 'make the code changes',
      'make the fix', 'make that change',
      'apply the fix', 'apply the change', 'apply that',
      'raise a pr', 'raise the pr', 'create a pr', 'create the pr', 'open a pr',
      'raise a pull request', 'create a pull request', 'open a pull request',
      'submit a pr', 'make a pr', 'can you pr',
      'proceed', 'yes fix', 'yes do it', 'ok fix', 'ok do it', 'please fix',
      'go fix', 'lets fix', "let's fix", 'can you fix', 'pls fix',
      'code fix', 'the fix', 'help me fix', 'help with the fix', 'help with fix',
      'make fix', 'create fix', 'write fix', 'write the fix',
      'switch to code change', 'switch mode', 'code change mode',
    ];
    // Also check for "fix" + "please" or "implement" + "change" anywhere in message
    const hasFix = lowerText.includes('fix');
    const hasPlease = lowerText.includes('please');
    const hasImplement = lowerText.includes('implement');
    const hasChange = lowerText.includes('change');
    const hasCodeChangeKeyword = codeChangeKeywords.some(kw => lowerText.includes(kw))
      || (hasFix && hasPlease)
      || (hasImplement && hasChange);

    if (hasCodeChangeKeyword) {
      console.log(`[Slack] Code change keyword detected in: "${message.text.substring(0, 50)}"`);
      if (!info.proposedFix && info.result) {
        info.proposedFix = `Code change requested based on investigation findings`;
      }
      await this.transitionToCodeChange(investigationId, info, message);
      return;
    }

    // Check if we're in planning_discussion state and user is approving
    // Only LLM-classify approval/agreement when there's actually a pending fix proposal
    if (info.planningState === 'planning_discussion') {
      const followupClassification = await this.guard.classifyUserFollowup(
        message.text,
        info.planningState
      );

      console.log(`[Slack] Follow-up in planning_discussion: type=${followupClassification.type}, confidence=${followupClassification.confidence}`);

      // If user approves or agrees with implementation, transition to code change
      // In planning_discussion state, both "approval" (explicit) and "agreement" (implicit) should trigger transition
      if ((followupClassification.type === 'approval' || followupClassification.type === 'agreement') &&
          followupClassification.confidence >= 0.6) {
        console.log(`[Slack] User ${followupClassification.type === 'approval' ? 'approved' : 'agreed to'} implementation, transitioning to code change`);
        await this.transitionToCodeChange(investigationId, info, message);
        return;
      }

      // If user aborts, clear proposedFix so the button stops appearing.
      // If the user asks again later, keyword detection will catch it and
      // transition directly without needing the button.
      if (followupClassification.type === 'abort') {
        console.log(`[Slack] User aborted planning`);
        info.planningState = 'investigating';
        info.proposedFix = undefined;
        this.activeInvestigations.set(investigationId, info);
        // NOTE: Transient UI state - no persistence needed
        await this.app.client.chat.postMessage({
          channel: info.channel,
          thread_ts: info.threadTs,
          text: `Planning cancelled. Let me know if you have other questions.`,
        });
        return;
      }

      // Otherwise continue with normal follow-up (question, agreement, tangent)
    }

    // Post a status message for the follow-up
    const statusResult = await this.app.client.chat.postMessage({
      channel: info.channel,
      thread_ts: info.threadTs,
      text: `:hourglass_flowing_sand: Following up...`,
    });

    // Post a progress message that will show Claude's thinking
    const progressResult = await this.app.client.chat.postMessage({
      channel: info.channel,
      thread_ts: info.threadTs,
      text: `:brain: _Thinking..._`,
    });

    // Update the investigation info with new status and progress messages
    const updatedInfo = {
      ...info,
      statusMessageTs: statusResult.ts!,
      progressMessageTs: progressResult.ts!,
      lastStatus: undefined,  // Clear last status
      textBuffer: '',  // Clear buffer for new follow-up
      codeChangeButtonPosted: false,  // Reset so completion handler posts the response
      lastTextChunk: undefined,  // Clear stale final chunk from previous completion
    };
    this.activeInvestigations.set(investigationId, updatedInfo);
    // NOTE: Transient UI state - no persistence needed

    // Send follow-up via NATS (includes any attached files in the prompt)
    await this.nats.publish(Topics.investigationFollowup(investigationId), {
      id: investigationId,
      botId: BOT_ID,
      prompt: fullFollowupText,
      slackUserId: message.userId,
      slackUserName: message.userName,
      slackUserEmail: message.userEmail,
      slackThreadTs: message.threadTs || message.messageTs,
      timestamp: new Date().toISOString(),
    });

    // Track last sent message timestamp for deduplication
    this.activeInvestigations.set(investigationId, {
      ...this.activeInvestigations.get(investigationId)!,
      lastSentMessageTs: message.messageTs,
    });

    console.log(`[Slack] Sent follow-up for investigation ${investigationId}`);
  }

  /**
   * Transition from investigation to code change workflow
   * Called when user approves implementation after Claude proposed a fix
   */
  private async transitionToCodeChange(
    investigationId: string,
    info: InvestigationInfo,
    message: SlackIncomingMessage
  ): Promise<void> {
    if (!this.nats) return;

    // Update planning state
    info.planningState = 'ready_to_implement';
    this.activeInvestigations.set(investigationId, info);
    // NOTE: Transient UI state - no persistence needed

    // Post status message and store ts for streaming updates
    const planStatusMsg = await this.app.client.chat.postMessage({
      channel: info.channel,
      thread_ts: info.threadTs,
      text: `:hammer_and_wrench: Creating implementation plan and Linear ticket...`,
    });
    // Store the message ts so text chunks can update it with streaming content
    info.progressMessageTs = planStatusMsg.ts;

    // Send a follow-up asking Claude to create ticket and plan using skills
    // Claude will use linear-api skill to create ticket and create-plan skill to write the plan
    const plansWorktreePath = `/repos/sessions/plans-${investigationId.split('-')[0]}`;

    // Detect existing tickets and plan PR from investigation output
    const investigationResult = info.result || '';
    const existingTicketPattern = /\b[A-Z]{2,5}-\d+\b/g;
    const existingTickets = [...new Set(Array.from(investigationResult.matchAll(existingTicketPattern), m => m[0]))];
    const existingPlanPrMatch = investigationResult.match(/https:\/\/github\.com\/fanatics-live\/plans\/pull\/\d+/i);
    const existingPlanPr = existingPlanPrMatch ? existingPlanPrMatch[0] : null;

    if (existingTickets.length > 0) {
      console.log(`[Slack] Found existing tickets in investigation: ${existingTickets.join(', ')}`);
    }
    if (existingPlanPr) {
      console.log(`[Slack] Found existing plan PR in investigation: ${existingPlanPr}`);
    }

    // Build Step 1 based on whether tickets already exist
    const step1 = existingTickets.length > 0
      ? `## Step 1: Use existing Linear tickets

The following tickets were ALREADY CREATED during the investigation: ${existingTickets.join(', ')}
Do NOT create new Linear tickets. Use these existing ticket identifiers for the plan.`
      : `## Step 1: Create Linear tickets

First, call \`Skill("fan:linear-api")\` to load the Linear API instructions.
Then FOLLOW those instructions to create tickets using the curl commands.

TICKET SPLITTING — create SEPARATE tickets when:
- Changes span DIFFERENT repos (e.g., a live-api fix and a live-web fix = 2 tickets)
- Changes in the SAME repo are distinct and independent (err on the side of more tickets)
Each ticket = one coding agent working independently. Choose the appropriate team per ticket (IRB for live-api, LBW for live-web, etc.).

For each ticket:
- Use a clear title summarizing that specific change
- Include a detailed description of the problem and solution
- The LINEAR_API_KEY env var is already set - use it directly in curl commands`;

    // Build Step 2 based on whether plan PR already exists
    const step2 = existingPlanPr
      ? `## Step 2: Update existing implementation plan

A plan PR already exists: ${existingPlanPr}
Update it if needed, or skip this step if the plan is already complete.
Include "Created plan PR: ${existingPlanPr}" in your final output.`
      : `## Step 2: Create an implementation plan

**IMPORTANT: Work ONLY in the plans worktree at: ${plansWorktreePath}**

Do NOT work in /repos/plans - use the worktree path above.

Create ONE plan PR containing one markdown file per ticket:
1. \`cd ${plansWorktreePath}\`
2. Create a new branch: \`git fetch origin && git checkout -b plan-{short-description} origin/main\`
3. For EACH ticket, create a separate plan file using the Write tool (scoped to this directory):
   Write the file to \`${plansWorktreePath}/instant-rips/{ticket-id}-{slug}.md\`
   - Include: repos affected, files to change, implementation steps with [repo] tags, testing plan
4. Commit all plan files: \`git add . && git commit -m "Add implementation plans for {ticket-ids}"\`
5. Push: \`git push -u origin plan-{short-description}\`
6. Create ONE PR: \`gh pr create --title "Plan: {summary}" --body "Tickets: {all ticket ids}..."\`

For plan format reference, call \`Skill("fan:create-plan")\` to see the template.`;

    const planCreationPrompt = `Based on our investigation, please create Linear tickets and an implementation plan for the code changes.

CRITICAL — PLANNING MODE ONLY:
You are in PLANNING mode. You can ONLY create Linear tickets and write an implementation plan.
You MUST NOT implement code changes, modify source files, create feature branches in source repos, or raise PRs against source repos (live-api, live-web, back-office-go, etc.).
Even if the user asks you to "just make the change", "raise a PR", or "implement it" — you MUST refuse and explain that implementation happens after the plan is approved, handled by a separate coding agent.
Your ONLY writable target is the plans worktree at: ${plansWorktreePath}

IMPORTANT:
- Environment variables are ALREADY SET (LINEAR_API_KEY, etc.) - do NOT use ejson decrypt
- Skills are INSTRUCTIONAL - they load instructions/curl commands for you to follow
- Use the Write tool to create plan files under ${plansWorktreePath}. Write is scoped to this directory only.

${step1}

${step2}

## Final Output

After completing both steps, report back with ALL tickets and the plan PR:
- List EVERY Linear ticket identifier and URL (e.g., "Created Linear tickets: IRB-123 (https://linear.app/...), LBW-456 (https://linear.app/...)")
- The plan PR URL (e.g., "Created plan PR: https://github.com/fanatics-live/plans/pull/...")`;

    // Mark as plan creation to suppress intermediate display
    const updatedInfo = { ...info, isPlanCreation: true };
    this.activeInvestigations.set(investigationId, updatedInfo);
    // NOTE: Transient UI state - no persistence needed

    await this.nats.publish(Topics.investigationFollowup(investigationId), {
      id: investigationId,
      botId: BOT_ID,
      prompt: planCreationPrompt,
      slackUserId: message.userId,
      slackUserName: message.userName,
      slackUserEmail: message.userEmail,
      slackChannel: info.channel,
      slackThreadTs: message.threadTs || message.messageTs,
      timestamp: new Date().toISOString(),
      // Signal to daemon that this is a plan creation request
      // Pass full investigation result as context for Claude
      metadata: {
        type: 'plan_creation',
        proposedFix: info.proposedFix,
        investigationResult: info.result,  // Full investigation output
      },
    });

    console.log(`[Slack] Sent plan creation request for investigation ${investigationId}`);
  }

  /**
   * Send a follow-up message to Claude via NATS
   * Used for automatic system follow-ups (e.g., after detecting unsupported repo)
   */
  private async sendFollowupToClaude(
    investigationId: string,
    info: InvestigationInfo,
    message: string
  ): Promise<void> {
    if (!this.nats) return;

    // Reset completion guard so the response isn't dropped
    info.codeChangeButtonPosted = false;
    info.lastTextChunk = undefined;
    this.activeInvestigations.set(investigationId, info);

    await this.nats.publish(Topics.investigationFollowup(investigationId), {
      id: investigationId,
      botId: BOT_ID,
      prompt: message,
      slackUserId: 'system',
      slackUserName: 'agent0',
      slackChannel: info.channel,
      slackThreadTs: info.threadTs,
      timestamp: new Date().toISOString(),
      metadata: {
        type: 'system_followup',
        reason: 'unsupported_repo_redirect',
      },
    });

    console.log(`[Slack] Sent system follow-up to investigation ${investigationId}`);
  }

  /**
   * Start a code change workflow
   */
  private async startCodeChange(
    userId: string,
    userName: string,
    channel: string,
    threadTs: string | undefined,
    prompt: string,
    suggestedRepo: AppContext
  ): Promise<void> {
    if (!this.config.codingChannelId) {
      console.error('[Slack] Code change not configured (no codingChannelId)');
      await this.app.client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: ':warning: Code change not configured. Please contact an administrator.',
      });
      return;
    }

    // Look for prior investigation in the same thread to get context
    let investigationContext: string | undefined;
    if (threadTs) {
      const priorInvestigationId = this.findInvestigationByThread(channel, threadTs);
      if (priorInvestigationId) {
        const priorInvestigation = this.activeInvestigations.get(priorInvestigationId);
        if (priorInvestigation?.result) {
          investigationContext = priorInvestigation.result;
          console.log(`[Slack] Found prior investigation ${priorInvestigation.shortId} in thread, including context`);
        }
      }
    }

    const requestId = uuidv4();
    const shortId = requestId.substring(0, 8);

    // Create an entry in activeInvestigations so we can track status updates
    // The coordinator will send updates to this ID
    const info: InvestigationInfo = {
      shortId,
      channel,
      threadTs: threadTs || '',
      createdAt: new Date().toISOString(),
      prompt,
      textBuffer: '',
      isPlanCreation: true, // Mark as code change/plan creation
    };
    this.activeInvestigations.set(requestId, info);
    // NOTE: Transient UI state - no persistence needed

    const request: CodeChangeRequest = {
      id: requestId,
      botId: BOT_ID,
      slackUserId: userId,
      slackUserName: userName,
      slackChannel: channel,
      slackThreadTs: threadTs || '',
      prompt,
      repos: suggestedRepo !== 'all' ? [suggestedRepo] : undefined,
      investigationContext,
      createdAt: new Date().toISOString(),
    };

    // Send to daemon via NATS (daemon handles coordinator logic)
    if (!this.nats) {
      console.error('[Slack] NATS not connected, cannot start code change');
      return;
    }
    await this.nats.publish(Topics.codeChangeRequest(), request);
    console.log(`[Slack] Started code change ${requestId} (${shortId})${investigationContext ? ' (with investigation context)' : ''}`);
  }

  // Note: handleCoordinatorReply was removed - coordinator runs in daemon
  // Text commands like "go", "abort" are handled via button clicks which publish to NATS

  /**
   * Check if a message was recently processed (deduplication)
   * Slack socket mode can sometimes deliver duplicate events during reconnection
   */
  private isMessageDuplicate(messageTs: string): boolean {
    if (this.recentlyProcessedMessages.has(messageTs)) {
      console.log(`[Slack] Skipping duplicate message: ${messageTs}`);
      return true;
    }
    // Add to recent messages and schedule cleanup
    this.recentlyProcessedMessages.add(messageTs);
    setTimeout(() => {
      this.recentlyProcessedMessages.delete(messageTs);
    }, this.MESSAGE_DEDUP_TTL_MS);
    return false;
  }

  /**
   * Handle reply in a child agent thread
   */
  private async handleChildAgentReply(
    sessionId: string,
    repo: string,
    message: SlackIncomingMessage
  ): Promise<void> {
    // Deduplication check - Slack can sometimes send duplicate events
    if (this.isMessageDuplicate(message.messageTs)) {
      return;
    }

    console.log(`[Slack] Child agent reply for ${repo}: ${message.text}`);

    // Look up the actual coding session by threadTs to get its session ID
    // (sessionId param here is the coordinator ID from childAgentThreadsByThread, not the coding session ID)
    if (this.nats) {
      const codingSession = await this.lookupSession({ threadTs: message.threadTs });
      if (codingSession && codingSession.type === 'coding' && codingSession.sessionId) {
        let childRoles: string[] | undefined;
        try {
          const rr = await this.roleResolver.resolveUserRoles(message.userId);
          childRoles = rr.roles;
        } catch { /* non-fatal */ }

        await this.nats.publish(Topics.sessionFollowup(codingSession.sessionId), {
          sessionId: codingSession.sessionId,
          text: message.text,
          userId: message.userId,
          repo,
          roles: childRoles,
        });
      } else {
        // Fallback: use the old topic with coordinator ID (for sessions without metadata)
        console.warn(`[Slack] Could not find coding session for thread ${message.threadTs}, falling back to coordinator topic`);
        await this.nats.publish(Topics.codeChangeChildAgent(sessionId, repo), {
          sessionId,
          repo,
          type: 'user_message',
          text: message.text,
          userId: message.userId,
          timestamp: new Date().toISOString(),
        });
      }
    }
  }

  /**
   * Handle coordinator status updates
   */
  private handleCoordinatorStatusUpdate(update: CoordinatorStatusUpdate): void {
    console.log(`[Slack] Coordinator status update: ${update.coordinatorId} -> ${update.status}`);

    // Publish to NATS for other components
    if (this.nats) {
      this.nats.publish(Topics.codeChangeCoordinatorStatus(update.coordinatorId), update);
    }
  }

  private async handleResume(
    message: SlackIncomingMessage,
    shortId: string
  ): Promise<void> {
    // Find the full investigation ID from the short ID
    const fullId = this.findInvestigationByShortId(shortId);

    if (!fullId) {
      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text: `:warning: No active investigation found with session ID \`${shortId}\`.\nActive sessions: ${Array.from(this.activeInvestigations.values()).map(i => i.shortId).join(', ') || 'none'}`,
      });
      return;
    }

    const info = this.activeInvestigations.get(fullId)!;

    // Update to use the new thread
    this.activeInvestigations.set(fullId, {
      ...info,
      threadTs: message.threadTs || message.messageTs,
      channel: message.channel,
    });
    // NOTE: Transient UI state - no persistence needed

    await this.app.client.chat.postMessage({
      channel: message.channel,
      thread_ts: message.threadTs,
      text: `:link: Reconnected to investigation \`${info.shortId}\`.\nOriginal thread: ${info.channel}\nYou can now send follow-up questions here.`,
    });

    console.log(`[Slack] Resumed investigation ${fullId} in new thread`);
  }

  private async handleBotnetCommand(
    message: SlackIncomingMessage,
    intent: any
  ): Promise<void> {
    if (!this.nats) return;

    const requestId = uuidv4();

    // Post acknowledgment
    await this.app.client.chat.postMessage({
      channel: message.channel,
      thread_ts: message.threadTs,
      text: `:robot_face: Sending botnet command: \`${intent.command}\``,
    });

    // Send botnet request via NATS
    const request: BotnetRequest = {
      requestId,
      commandType: intent.command,
      targetHosts: 'all',
      params: intent.params,
      slackUserId: message.userId,
      slackChannel: message.channel,
      slackThreadTs: message.threadTs || message.messageTs,
      timestamp: new Date().toISOString(),
    };

    await this.nats.publish(Topics.botnetRequest(), request);
  }

  /**
   * Handle set-figma-token admin command.
   * Restricted to AGENT0_ADMIN_CHANNEL_ID. Stores token in AWS SM and writes to .credentials.json.
   */
  private async handleSetFigmaToken(message: SlackIncomingMessage, payload: string): Promise<void> {
    const adminChannelId = process.env.AGENT0_ADMIN_CHANNEL_ID;
    if (!adminChannelId || message.channel !== adminChannelId) {
      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs || message.messageTs,
        text: ':no_entry: This command can only be used in the admin channel.',
      });
      return;
    }

    // Delete the message immediately -- it contains a secret
    try {
      await this.app.client.chat.delete({
        channel: message.channel,
        ts: message.messageTs,
      });
    } catch (err) {
      console.warn(`[Slack] Failed to delete admin message containing token: ${err}`);
    }

    try {
      // Validate the payload before forwarding
      decodeFigmaTokenPayload(payload);

      // Forward to daemon via NATS -- daemon writes .credentials.json on its own filesystem
      await this.nats!.publish(Topics.adminSetFigmaToken(), {
        payload,
        userId: message.userId,
        channel: message.channel,
      });

      await this.app.client.chat.postMessage({
        channel: message.channel,
        text: ':white_check_mark: Figma OAuth token forwarded to daemon. Active for next Claude CLI session.',
      });
      console.log(`[Slack] Figma token forwarded to daemon by user ${message.userId}`);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await this.app.client.chat.postMessage({
        channel: message.channel,
        text: `:x: Failed to set Figma token: ${errMsg}`,
      });
      console.error(`[Slack] Failed to set Figma token: ${errMsg}`);
    }
  }

  /**
   * Run Ollama benchmark (same query N times) and post tokens/s + latency.
   * Uses OLLAMA_URL from env. Model from Slack or OLLAMA_GUARD_MODEL. Bypasses daemon and relevance checks.
   */
  private async handleOllamaBenchmark(
    message: SlackIncomingMessage,
    runs: number,
    modelOverride?: string
  ): Promise<void> {
    const model = modelOverride || process.env.OLLAMA_GUARD_MODEL || 'llama3.2:3b';
    const config: OllamaBenchmarkConfig = {
      ollamaUrl: process.env.OLLAMA_URL || 'http://localhost:11434',
      model,
      timeoutMs: 60000,
    };
    await this.app.client.chat.postMessage({
      channel: message.channel,
      thread_ts: message.threadTs,
      text: `:chart_with_downwards_trend: Running benchmark: ${runs} runs, model \`${model}\` @ ${config.ollamaUrl}...`,
    });
    try {
      const result = await runOllamaBenchmark(config, runs);
      const text = formatBenchmarkResult(result, `Ollama benchmark (${config.model})`);
      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text: `:x: Benchmark failed: ${msg}`,
      });
    }
  }

  private async handleStatusRequest(message: SlackIncomingMessage): Promise<void> {
    // Request status from daemon
    // For now, just acknowledge
    await this.app.client.chat.postMessage({
      channel: message.channel,
      thread_ts: message.threadTs,
      text: ':information_source: Checking status...',
    });
  }

  private async handleListSkills(message: SlackIncomingMessage): Promise<void> {
    if (!this.nats) return;

    try {
      const { skills } = await this.nats.request<Record<string, never>, {
        skills: Array<{
          name: string;
          description: string;
          modes: string[];
          repos: string[];
          envAvailable: boolean;
          missingEnvVars: string[];
        }>;
      }>(Topics.skillsList(), {}, { timeout: 30_000 });

      const lines: string[] = [`*Installed Skills* (${skills.length})\n`];
      for (const s of skills) {
        const envIcon = s.envAvailable ? ':white_check_mark:' : ':warning:';
        let line = `${envIcon} *${s.name}* — ${s.description}`;
        line += `\n    modes: ${s.modes.join(', ')} | repos: ${s.repos.join(', ') || '*'}`;
        if (!s.envAvailable) {
          line += `\n    missing env: ${s.missingEnvVars.join(', ')}`;
        }
        lines.push(line);
      }

      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text: lines.join('\n'),
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text: `:warning: Failed to list skills: ${errMsg}`,
      });
    }
  }

  private async handleValidateSkills(message: SlackIncomingMessage, skillName?: string): Promise<void> {
    if (!this.nats) return;

    const label = skillName ? `skill \`${skillName}\`` : 'all skills';
    await this.app.client.chat.postMessage({
      channel: message.channel,
      thread_ts: message.threadTs,
      text: `:mag: Validating ${label}...`,
    });

    try {
      const report = await this.nats.request<{ skillName?: string }, SkillValidationReport>(
        Topics.skillsValidate(),
        { skillName },
        { timeout: 30_000 },
      );

      const lines = this.formatReadinessReport(report);

      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text: lines.join('\n'),
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text: `:warning: Skill validation failed: ${errMsg}`,
      });
    }
  }

  private async handleTestSkills(message: SlackIncomingMessage, skillName?: string): Promise<void> {
    if (!this.nats) return;

    const label = skillName ? `skill \`${skillName}\`` : 'all skills';
    await this.app.client.chat.postMessage({
      channel: message.channel,
      thread_ts: message.threadTs,
      text: `:test_tube: Testing ${label}... this will take a minute (Claude exercises each skill).`,
    });

    try {
      const report = await this.nats.request<{ skillName?: string }, SkillValidationReport>(
        Topics.skillsTest(),
        { skillName },
        { timeout: 180_000 },
      );

      const lines = this.formatReadinessReport(report);

      // Append integration test results
      const integ = report.integration;
      if (integ?.ran) {
        lines.push('');
        lines.push(`*Integration Test* (${integ.model}, ${(integ.durationMs / 1000).toFixed(1)}s):`);
        if (integ.error) {
          lines.push(`:x: ${integ.error}`);
        } else {
          for (const r of integ.results) {
            const icon = r.passed ? ':white_check_mark:' : ':x:';
            lines.push(`${icon} *${r.name}* — ${r.output}`);
          }
        }
      }

      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text: lines.join('\n'),
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.app.client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text: `:warning: Skill test failed: ${errMsg}`,
      });
    }
  }

  private formatReadinessReport(report: SkillValidationReport): string[] {
    const lines: string[] = [];

    if (!report.manifestOk) {
      lines.push(`:x: Manifest load failed: ${report.manifestError}`);
      return lines;
    }

    lines.push(`*Skills Report* (${(report.durationMs / 1000).toFixed(1)}s)`);
    lines.push(`Total: ${report.totalSkills} | :white_check_mark: ${report.passed} | :x: ${report.failed} | :fast_forward: ${report.skipped}`);
    lines.push('');

    lines.push('*Readiness Checks:*');
    for (const r of report.results) {
      const icon = r.smokeTest.skipped
        ? ':fast_forward:'
        : (r.structural.skillFileExists && r.structural.envVarsSet && r.smokeTest.passed)
          ? ':white_check_mark:'
          : ':x:';
      let detail = `${icon} *${r.name}*`;

      if (!r.structural.skillFileExists) {
        detail += ' — SKILL.md not found';
      }
      if (r.structural.missingScripts.length > 0) {
        detail += ` — missing scripts: ${r.structural.missingScripts.join(', ')}`;
      }
      if (r.smokeTest.skipped) {
        detail += ` — ${r.smokeTest.output}`;
      } else if (!r.smokeTest.passed) {
        detail += ` — ${r.smokeTest.error || r.smokeTest.output}`;
      }
      lines.push(detail);
    }

    return lines;
  }

  private async sendHelp(channel: string, threadTs?: string): Promise<void> {
    const helpText = `
*Agent0 - Production Investigation Bot*

*Investigation Commands:*
• \`investigate <app> <issue>\` - Start investigation
• \`@Agent0 look into <issue>\` - Investigate mentioned issue
• Apps: \`live-api\`, \`live-web\`, \`collect-web\`, \`unified-seller-tools\`, \`data-dbt-airflow\`, \`live-os\`, \`back-office\`, \`pwcc\`, \`product-sync-service\`, \`umbrella\`, \`fanatics-live-ios\`, \`fanatics-live-android\`, \`sensu\`, \`all\`

*Context Hints:*
Include any of these to help the investigation:
• Stream/show ID
• Order ID
• User email
• Error message
• Time range (e.g., "last 30 mins")

*Botnet Commands:*
• \`botnet status\` - Get botnet host status
• \`botnet ping\` - Ping all hosts
• \`botnet start-autonomous <show-ids>\` - Start autonomous mode

*Infra / Debug:*
• \`list skills\` or \`show skills\` - List all installed agentskills and their status
• \`validate skills\` or \`check skills\` - Quick readiness check (env vars, tools, repos)
• \`test skills\` - Full integration test (Claude exercises each skill via CLI)
• \`benchmark local models\` or \`ollama benchmark\` - Run Ollama latency/tokens-per-sec benchmark (uses \`OLLAMA_URL\`). Optional: \`benchmark local models 20\`, \`benchmark local models llama3.2:1b\`, or \`benchmark local models 20 llama3.2:1b\` (runs 3–50, model any Ollama model).

*Examples:*
\`\`\`
investigate live-api instant rips failing on stream abc-123
look into slow checkout for user john@example.com
botnet status
\`\`\`
    `.trim();

    await this.app.client.chat.postMessage({
      channel,
      thread_ts: threadTs,
      text: helpText,
      mrkdwn: true,
    });
  }

  private async sendUnknownCommand(message: SlackIncomingMessage): Promise<void> {
    await this.app.client.chat.postMessage({
      channel: message.channel,
      thread_ts: message.threadTs,
      text: "I'm not sure what you're asking. Try `help` to see available commands, or describe the issue you want to investigate.",
    });
  }

  private async subscribeToResponses(): Promise<void> {
    if (!this.nats) return;

    // Subscribe to daemon ready/heartbeat announcements
    await this.nats.subscribe<DaemonReadyMessage>(
      Topics.daemonReady(),
      async (msg) => {
        const wasDown = !this.daemonReady;
        this.lastHeartbeat = Date.now();

        if (wasDown) {
          console.log(`[Slack] Daemon ready at ${new Date(msg.timestamp).toISOString()}`);
          this.daemonReady = true;
          // Process any queued messages
          await this.processQueuedMessages();
        }
      }
    );
    console.log('[Slack] Subscribed to daemon ready/heartbeat topic');

    // Start heartbeat monitoring - check every 15s if daemon is still alive
    this.heartbeatCheckInterval = setInterval(() => {
      if (this.daemonReady && this.lastHeartbeat > 0) {
        const timeSinceHeartbeat = Date.now() - this.lastHeartbeat;
        if (timeSinceHeartbeat > this.HEARTBEAT_TIMEOUT_MS) {
          console.warn(`[Slack] Daemon appears to be down (no heartbeat for ${Math.round(timeSinceHeartbeat / 1000)}s)`);
          this.daemonReady = false;
        }
      }
    }, 15000);

    // Subscribe to scheduled task triggers from the daemon's SchedulerService
    await this.nats.subscribe<ScheduledTaskTrigger>(
      Topics.scheduledTrigger(),
      async (trigger) => {
        if (trigger.botId && trigger.botId !== BOT_ID) return;

        console.log(`[Slack] Received scheduled task trigger: ${trigger.name}`);

        try {
          const result = await this.app.client.chat.postMessage({
            channel: trigger.channel,
            text: `:clock9: *Scheduled task: ${trigger.name}*\n_Running scheduled prompt..._`,
          });

          if (!result.ts) {
            console.error(`[Slack] Failed to post scheduled task message for ${trigger.name}`);
            return;
          }

          const investigationId = uuidv4();
          const shortId = investigationId.substring(0, 8);

          const progressResult = await this.app.client.chat.postMessage({
            channel: trigger.channel,
            thread_ts: result.ts,
            text: `:brain: _Thinking..._`,
          });

          this.activeInvestigations.set(investigationId, {
            threadTs: result.ts,
            channel: trigger.channel,
            shortId,
            createdAt: new Date().toISOString(),
            app: trigger.app,
            prompt: trigger.prompt,
            statusMessageTs: result.ts,
            progressMessageTs: progressResult.ts!,
            textBuffer: '',
            isScheduledTask: true,
            scheduledTaskName: trigger.name,
            scheduledTaskResultDisplay: trigger.resultDisplay || 'root',
          });

          const request: InvestigationRequest = {
            id: investigationId,
            botId: BOT_ID,
            slackUserId: trigger.createdBy,
            slackUserName: trigger.createdByName,
            slackChannel: trigger.channel,
            slackThreadTs: result.ts,
            app: trigger.app,
            prompt: trigger.prompt,
            createdAt: new Date().toISOString(),
          };

          await this.nats!.publish(Topics.investigationRequest(), request);
          console.log(`[Slack] Started scheduled investigation ${investigationId} for "${trigger.name}"`);
        } catch (err) {
          console.error(`[Slack] Failed to handle scheduled trigger "${trigger.name}":`, err);
        }
      }
    );
    console.log('[Slack] Subscribed to scheduled task triggers');

    // Subscribe to poll status events from PollWatcher
    await this.nats.subscribe<PollStatusEvent>(
      Topics.pollStatus(),
      async (event) => {
        if (event.botId && event.botId !== BOT_ID) return;

        try {
          console.log(`[Slack] Poll status event: type=${event.type} poll="${event.pollName}" elapsed=${event.elapsedSeconds}s progress="${event.progress?.substring(0, 80) || ''}"`);

          const elapsed = this.formatElapsed(event.elapsedSeconds);
          const estimate = event.expectedDurationSeconds
            ? ` | Est. ~${Math.round(event.expectedDurationSeconds / 60)}min`
            : '';

          switch (event.type) {
            case 'started': {
              const msg = await this.app.client.chat.postMessage({
                channel: event.slackChannel,
                thread_ts: event.slackThreadTs,
                text: `:hourglass_flowing_sand: *Watching: ${event.pollName}* | Status: pending | Running ${elapsed}${estimate}`,
              });
              if (msg.ts) {
                this.pollStatusMessages.set(event.pollName, msg.ts);
              }
              break;
            }
            case 'update': {
              const existingTs = this.pollStatusMessages.get(event.pollName);
              const text = `:hourglass_flowing_sand: *Watching: ${event.pollName}* | ${event.progress || event.status} | Running ${elapsed}${estimate}`;
              if (existingTs) {
                await this.app.client.chat.update({
                  channel: event.slackChannel,
                  ts: existingTs,
                  text,
                });
              } else {
                const msg = await this.app.client.chat.postMessage({
                  channel: event.slackChannel,
                  thread_ts: event.slackThreadTs,
                  text,
                });
                if (msg.ts) {
                  this.pollStatusMessages.set(event.pollName, msg.ts);
                }
              }
              break;
            }
            case 'completed':
            case 'failed':
            case 'timeout':
            case 'cancelled': {
              const existingTs = this.pollStatusMessages.get(event.pollName);
              const icons = { completed: ':white_check_mark:', failed: ':x:', timeout: ':alarm_clock:', cancelled: ':no_entry_sign:' };
              const verbs = { completed: 'completed', failed: 'failed', timeout: 'timed out', cancelled: 'cancelled' };
              const icon = icons[event.type];
              const verb = verbs[event.type];

              // Update the live-updating watch message to show final state
              if (existingTs) {
                await this.app.client.chat.update({
                  channel: event.slackChannel,
                  ts: existingTs,
                  text: `${icon} *${event.pollName}* ${verb} after ${elapsed}`,
                });
              }

              // Post a new message so the user gets notified (edited messages don't re-surface)
              const progressInfo = event.progress ? ` — ${event.progress}` : '';
              await this.app.client.chat.postMessage({
                channel: event.slackChannel,
                thread_ts: event.slackThreadTs,
                text: `${icon} *${event.pollName}* ${verb} after ${elapsed}${progressInfo}`,
              });

              this.pollStatusMessages.delete(event.pollName);
              break;
            }
          }
        } catch (err) {
          console.error(`[Slack] Failed to handle poll status for "${event.pollName}":`, err);
        }
      }
    );
    console.log('[Slack] Subscribed to poll status events');

    // Subscribe to all investigation responses using wildcard
    await this.nats.subscribe<InvestigationResponseChunk>(
      Topics.investigationResponsesAll(),
      async (response) => {
        // Filter by botId - only process responses for this bot instance
        if (response.botId && response.botId !== BOT_ID) {
          return; // Response is for a different bot
        }

        let info = this.activeInvestigations.get(response.id);
        // Recover investigation thread from daemon metadata after bot restart (Option A from plans repo)
        if (!info) {
          const sessionInfo = await this.lookupSession({ sessionId: response.id });
          if (sessionInfo && isInvestigationSession(sessionInfo)) {
            const reconstructed = reconstructInvestigationInfo(sessionInfo, response.id);
            if (reconstructed) {
              this.activeInvestigations.set(response.id, reconstructed);
              info = reconstructed;
              console.log(`[Slack] Recovered investigation thread from session metadata for ${response.id}`);
            }
          }
        }
        if (!info) {
          console.warn(`[Slack] Dropping investigation chunk: no thread mapping (investigationId=${response.id})`);
          return;
        }

        // Detect new response round for already-completed session (e.g., poll watcher follow-up)
        if (!response.isComplete && info.codeChangeButtonPosted) {
          console.log(`[Slack] New follow-up detected for completed session ${response.id}, resetting dedup state`);
          info.codeChangeButtonPosted = false;
          info.textBuffer = '';
          info.lastTextChunk = undefined;
          info.progressMessageTs = undefined;
          info.isFollowup = true;
          this.activeInvestigations.set(response.id, info);
        }

        // Post response chunk to Slack thread
        let chunk = typeof response.chunk === 'string' ? response.chunk : '';
        const rawChunk = chunk; // Preserve raw content before formatting (for internal use)
        const chunkType = response.chunkType || 'text';

        console.log(`[Slack] Response chunk: id=${response.id} type=${chunkType} isComplete=${response.isComplete} chunkLen=${chunk.length} hasChunk=${!!chunk} trimLen=${chunk?.trim()?.length || 0}`);

        try {
          // Format for Slack display (tables + redaction) — inside try/catch to prevent silent failures
          if (chunk && chunkType === 'text') {
            chunk = this.guard.processOutputForSlack(chunk);
          }
          if (response.isComplete) {
            // Get current info with accumulated buffer
            const currentInfo = this.activeInvestigations.get(response.id) || info;
            let scheduledTaskFallbackToThread = false;

            // Skip if we already processed completion (prevents duplicate result posting)
            if (currentInfo.codeChangeButtonPosted) {
              console.log(`[Slack] Skipping duplicate completion for ${response.id}`);
              return;
            }

            // Use last text chunk as final result (just the answer, not all thinking)
            // Fall back to current chunk (the Claude CLI result text) if streaming chunks weren't accumulated
            const finalResult = currentInfo.lastTextChunk || chunk || '';
            // Keep full buffer for internal use (classifying response, etc.)
            // rawChunk fallback: the isComplete chunk from Claude CLI contains the full result text
            const fullBuffer = currentInfo.textBuffer || rawChunk || '';
            if (!currentInfo.textBuffer && rawChunk) {
              console.log(`[Slack] textBuffer was empty, using isComplete chunk as fallback (${rawChunk.length} chars)`);
            }

            // Update status message to show completion
            if (currentInfo.statusMessageTs) {
              let statusText: string;
              if (currentInfo.isFollowup) {
                statusText = `:white_check_mark: Followup complete`;
              } else if (currentInfo.isScheduledTask) {
                const resultMode = currentInfo.scheduledTaskResultDisplay || 'root';

                if (resultMode === 'thread') {
                  // Thread mode: short status in root, full result posted as thread reply (like regular investigations)
                  statusText = `:white_check_mark: *Scheduled task: ${currentInfo.scheduledTaskName}* completed\n*Session:* \`${currentInfo.shortId}\``;
                  scheduledTaskFallbackToThread = true; // reuse the flag to trigger thread posting below
                } else {
                  // Root mode (default): put the result directly in the root message.
                  // If the root update fails (msg_too_long), fall back to posting in thread
                  // so the result is never silently lost.
                  const formattedResult = finalResult ? this.guard.processOutputForSlack(finalResult) : '';
                  const slackByteLimit = 4000;
                  const footer = `\n\n_Session:_ \`${currentInfo.shortId}\``;
                  const header = `:white_check_mark: *Scheduled task: ${currentInfo.scheduledTaskName}*\n\n`;
                  const continued = `\n\n_(continued in thread)_`;
                  const fullBytes = Buffer.byteLength(header + formattedResult + footer, 'utf-8');
                  const needsTruncation = fullBytes > slackByteLimit;

                  let trimmedResult = formattedResult;
                  if (needsTruncation) {
                    while (Buffer.byteLength(header + trimmedResult + continued + footer, 'utf-8') > slackByteLimit && trimmedResult.length > 0) {
                      const currentBytes = Buffer.byteLength(header + trimmedResult + continued + footer, 'utf-8');
                      const excess = currentBytes - slackByteLimit;
                      const charsToRemove = Math.max(1, Math.ceil(excess / 3));
                      trimmedResult = formattedResult.substring(0, trimmedResult.length - charsToRemove);
                    }
                  }

                  try {
                    if (!needsTruncation) {
                      statusText = header + formattedResult + footer;
                    } else {
                      statusText = header + trimmedResult + continued + footer;
                      const remainder = formattedResult.substring(trimmedResult.length);
                      const chunkSize = 3500;
                      for (let i = 0; i < remainder.length; i += chunkSize) {
                        await this.app.client.chat.postMessage({
                          channel: currentInfo.channel,
                          thread_ts: currentInfo.threadTs,
                          text: remainder.substring(i, i + chunkSize),
                        });
                      }
                    }

                    await this.app.client.chat.update({
                      channel: currentInfo.channel,
                      ts: currentInfo.statusMessageTs,
                      text: statusText,
                    });
                  } catch (rootUpdateErr) {
                    console.warn(`[Slack] Failed to update root message for scheduled task, falling back to thread:`, rootUpdateErr);
                    statusText = header + footer;
                    scheduledTaskFallbackToThread = true;
                  }
                }
              } else {
                statusText = `:white_check_mark: Investigation complete\n*Session:* \`${currentInfo.shortId}\``;
              }

              if (!currentInfo.isScheduledTask || scheduledTaskFallbackToThread) {
                await this.app.client.chat.update({
                  channel: currentInfo.channel,
                  ts: currentInfo.statusMessageTs,
                  text: statusText,
                });
              }
            }

            // Delete the progress message - the final result will be posted as a new message
            // and the status message already shows completion
            if (currentInfo.progressMessageTs) {
              try {
                await this.app.client.chat.delete({
                  channel: currentInfo.channel,
                  ts: currentInfo.progressMessageTs,
                });
              } catch (e) {
                // Ignore deletion errors (message may already be deleted)
              }
            }

            // Post final result as new message (just the last chunk - the answer, not thinking)
            // Skip for scheduled tasks (result already in root message) and plan creation.
            // If the scheduled task root update failed, fall back to posting result in thread.
            if (finalResult && finalResult.trim() && !currentInfo.isPlanCreation && (!currentInfo.isScheduledTask || scheduledTaskFallbackToThread)) {
              // 1. Security validation via LLM (validates entire output in chunks)
              console.log(`[Slack] Validating final result security (${finalResult.length} chars)`);
              const securityResult = await this.guard.llmValidateOutput(finalResult);

              if (!securityResult.safe) {
                console.log(`[Slack] Output flagged by LLM guard: ${securityResult.reason}`);
                await this.app.client.chat.postMessage({
                  channel: currentInfo.channel,
                  thread_ts: currentInfo.threadTs,
                  text: `:warning: Response was flagged for review and is pending admin approval.`,
                });

                if (this.config.adminChannelId) {
                  const flagged: FlaggedResponse = {
                    investigationId: response.id,
                    channel: currentInfo.channel,
                    threadTs: currentInfo.threadTs,
                    response: finalResult,
                    reason: securityResult.reason || 'Unknown',
                    flaggedAt: new Date().toISOString(),
                    query: currentInfo.prompt || '(unknown query)',
                  };
                  this.pendingFlaggedResponses.set(response.id, flagged);

                  // Post header with metadata + action buttons
                  const adminHeaderResult = await this.app.client.chat.postMessage({
                    channel: this.config.adminChannelId,
                    text: `:shield: *Flagged Response* — Session \`${currentInfo.shortId}\``,
                    blocks: [
                      {
                        type: 'section',
                        text: {
                          type: 'mrkdwn',
                          text: `:shield: *Flagged Response*\n*Session:* \`${currentInfo.shortId}\`\n*Guard reason:* ${securityResult.reason}\n*Channel:* <#${currentInfo.channel}>`,
                        },
                      },
                      {
                        type: 'section',
                        text: {
                          type: 'mrkdwn',
                          text: `*Original query:*\n>${(currentInfo.prompt || '').substring(0, 500)}`,
                        },
                      },
                      { type: 'divider' },
                      {
                        type: 'actions',
                        elements: [
                          {
                            type: 'button',
                            text: { type: 'plain_text', text: 'Reveal to User', emoji: true },
                            style: 'primary',
                            action_id: 'reveal_flagged_response',
                            value: response.id,
                          },
                          {
                            type: 'button',
                            text: { type: 'plain_text', text: 'Confirm Block', emoji: true },
                            style: 'danger',
                            action_id: 'confirm_block_response',
                            value: response.id,
                          },
                        ],
                      },
                    ],
                  });

                  // Post the full formatted response as a threaded reply in admin
                  // (same content that would have gone to the user)
                  const formattedForAdmin = this.guard.processOutputForSlack(finalResult);
                  const adminThreadTs = adminHeaderResult.ts;
                  const ADMIN_CHUNK = 3500;
                  if (formattedForAdmin.length <= ADMIN_CHUNK) {
                    await this.app.client.chat.postMessage({
                      channel: this.config.adminChannelId,
                      thread_ts: adminThreadTs,
                      text: formattedForAdmin,
                    });
                  } else {
                    const adminLines = formattedForAdmin.split('\n');
                    let adminChunk = '';
                    for (const line of adminLines) {
                      if (adminChunk.length + line.length + 1 > ADMIN_CHUNK && adminChunk.length > 0) {
                        await this.app.client.chat.postMessage({
                          channel: this.config.adminChannelId,
                          thread_ts: adminThreadTs,
                          text: adminChunk,
                        });
                        adminChunk = '';
                      }
                      adminChunk += (adminChunk ? '\n' : '') + line;
                    }
                    if (adminChunk) {
                      await this.app.client.chat.postMessage({
                        channel: this.config.adminChannelId,
                        thread_ts: adminThreadTs,
                        text: adminChunk,
                      });
                    }
                  }

                  console.log(`[Slack] Posted flagged response to admin channel for review: ${response.id}`);
                }
              } else {
                // 2. Format for Slack (regex-based markdown transformation)
                const formattedResult = this.guard.processOutputForSlack(finalResult);
                console.log(`[Slack] Posting final result (${formattedResult.length} chars) to thread ${currentInfo.threadTs}`);
                await this.app.client.chat.postMessage({
                  channel: currentInfo.channel,
                  thread_ts: currentInfo.threadTs,
                  text: formattedResult,
                });
              }
            } else if (currentInfo.isPlanCreation) {
              console.log(`[Slack] Skipping raw response display for repo identification - coordinator will post formatted plan`);
            }

            const updatedInfo = {
              ...currentInfo,
              completedAt: new Date().toISOString(),
              result: fullBuffer || undefined,  // Store the complete investigation result
              textBuffer: undefined,  // Clear the buffer
              lastTextChunk: undefined,  // Clear last chunk
              lastStatus: undefined,  // Clear status
              codeChangeButtonPosted: true,  // Mark that we posted the button
            };
            this.activeInvestigations.set(response.id, updatedInfo);
            // NOTE: Transient UI state - no persistence needed
            console.log(`[Slack] Investigation ${response.id} completed (stored for pattern recognition)`);

            // Show code change button if a fix was previously proposed OR if classifier detects one now.
            // Skip if code change is already in flight.
            const buttonBlockStates = ['ready_to_implement', 'implementing'];
            const shouldBlockButton = buttonBlockStates.includes(currentInfo.planningState || '');
            if (!shouldBlockButton) {
              const hasPriorFix = !!currentInfo.proposedFix;
              let shouldShowButton = hasPriorFix;

              if (hasPriorFix) {
                console.log(`[Slack] Prior fix exists for ${response.id}, skipping classifier`);
              } else {
                // Check current response + prior investigation result for Linear tickets
                const searchText = [fullBuffer, currentInfo.result].filter(Boolean).join('\n');
                if (searchText) {
                  const ticketPattern = /\b[A-Z]{2,5}-\d+\b/g;
                  const tickets = [...new Set(Array.from(searchText.matchAll(ticketPattern), m => m[0]))];
                  if (tickets.length > 0) {
                    console.log(`[Slack] Linear tickets found (${tickets.join(', ')}), treating as fix proposal`);
                    currentInfo.proposedFix = `Fix proposed with ticket(s): ${tickets.join(', ')}`;
                    this.activeInvestigations.set(response.id, { ...currentInfo, proposedFix: currentInfo.proposedFix });
                    shouldShowButton = true;
                  }
                }
                // Fallback to Ollama classifier if no tickets found
                if (!shouldShowButton && fullBuffer) {
                  const responseClassification = await this.guard.classifyClaudeResponse(fullBuffer);
                  if (responseClassification.proposingFix) {
                    currentInfo.proposedFix = responseClassification.summary || 'Fix proposed';
                    this.activeInvestigations.set(response.id, { ...currentInfo, proposedFix: currentInfo.proposedFix });
                    shouldShowButton = true;
                  } else {
                    console.log(`[Slack] Skipping code change button - Claude is not proposing a fix (asking clarifying questions)`);
                  }
                }
              }

              if (shouldShowButton) {
                console.log(`[Slack] Posting code change button for ${response.id} (hasPriorFix=${hasPriorFix})`);
                await this.app.client.chat.postMessage({
                  channel: currentInfo.channel,
                  thread_ts: currentInfo.threadTs,
                  text: 'Switch to code change planning mode?',
                  blocks: [
                    {
                      type: 'section',
                      text: {
                        type: 'mrkdwn',
                        text: ':hammer_and_wrench: *Switch to code change planning mode?*\nThis will allow you to create a Linear ticket and implementation plan.',
                      },
                    },
                    {
                      type: 'actions',
                      elements: [
                        {
                          type: 'button',
                          text: { type: 'plain_text', text: 'Switch mode', emoji: true },
                          style: 'primary',
                          action_id: 'start_code_change',
                          value: response.id,
                        },
                        {
                          type: 'button',
                          text: { type: 'plain_text', text: 'No thanks', emoji: true },
                          action_id: 'dismiss_code_change',
                          value: response.id,
                        },
                      ],
                    },
                  ],
                });
              }
            }
          } else if (chunkType === 'status' && chunk && chunk.trim()) {
            // Skip UUID-formatted status (Claude session IDs) - not meant for display
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(chunk.trim());
            if (isUuid) {
              console.log(`[Slack] Skipping session ID status: ${chunk}`);
            } else if (info.statusMessageTs && chunk !== info.lastStatus) {
              // Update status message with progress (avoid duplicate updates)
              console.log(`[Slack] Updating status: ${chunk}`);
              await this.app.client.chat.update({
                channel: info.channel,
                ts: info.statusMessageTs,
                text: `${chunk}\n*Session:* \`${info.shortId}\``,
              });
              // Track last status to avoid duplicate updates
              const updatedInfo = { ...info, lastStatus: chunk };
              this.activeInvestigations.set(response.id, updatedInfo);
            }
          } else if (chunkType === 'text' && chunk && chunk.trim()) {
            // Accumulate RAW text in buffer (rawChunk) — formatting is applied at display time only.
            // Storing formatted text here caused double-formatting on completion (processOutputForSlack
            // was applied once when the chunk arrived and again in the isComplete handler).
            const currentBuffer = info.textBuffer || '';
            const newBuffer = currentBuffer + rawChunk;
            console.log(`[Slack] Processing text chunk (${rawChunk.length} chars, total buffer ${newBuffer.length} chars)`);

            // Update progress message with LATEST chunk only (replaces previous content)
            if (info.progressMessageTs) {
              // Slack chat.update limit is 4000 bytes (not chars — Unicode text inflates)
              let displayText = chunk;
              while (Buffer.byteLength(displayText, 'utf-8') > 3900) {
                displayText = displayText.slice(0, -200);
              }
              if (displayText.length < chunk.length) {
                displayText += '...';
              }

              try {
                await this.app.client.chat.update({
                  channel: info.channel,
                  ts: info.progressMessageTs,
                  text: displayText,
                });
              } catch (updateError) {
                console.warn(`[Slack] Failed to update progress message:`, updateError);
              }
            }

            // Store accumulated raw buffer and last raw chunk for final result
            const updatedInfo = { ...info, textBuffer: newBuffer, lastTextChunk: rawChunk };
            this.activeInvestigations.set(response.id, updatedInfo);

            // Check for unsupported repo modification attempts
            // (Claude trying to edit live-web, live-os, back-office-go, pwcc)
            try {
              const repoCheck = await this.guard.detectUnsupportedRepoChange(chunk);
              if (repoCheck.isUnsupportedRepo) {
                console.log(`[Slack] Unsupported repo change detected: ${repoCheck.repoName}`);
                // Tell user we don't support this repo
                await this.app.client.chat.postMessage({
                  channel: info.channel,
                  thread_ts: info.threadTs,
                  text: `:warning: I don't support code changes to \`${repoCheck.repoName}\` yet. I can only make changes to \`live-api\`, \`plans\`, and \`prod-change-control-scripts\`.\n\nLet me describe what needs to be changed instead...`,
                });
                // Send follow-up to Claude to just describe the changes
                await this.sendFollowupToClaude(response.id, info,
                  `Do not attempt to modify any files in ${repoCheck.repoName}. Instead, describe in detail what changes need to be made so the user can do it manually. Include file paths, line numbers if possible, and the exact code changes needed.`
                );
                return; // Skip further processing
              }
            } catch (repoError) {
              console.warn(`[Slack] Repo check failed:`, repoError);
            }

            // NOTE: Code change button is always shown on investigation completion
            // No need to classify response for fix proposals anymore
          } else {
            console.log(`[Slack] Skipping chunk (type=${chunkType}, len=${chunk.length}, rawLen=${rawChunk.length}, trimLen=${chunk?.trim()?.length || 0})`);
          }
        } catch (err) {
          console.error(`[Slack] Failed to post response chunk (type=${chunkType}, isComplete=${response.isComplete}):`, err);
        }
      }
    );

    // Also subscribe to completion events as a backup (response handler usually handles cleanup first)
    await this.nats.subscribe<InvestigationComplete>(
      Topics.investigationCompleteAll(),
      async (complete) => {
        // Filter by botId - only process completions for this bot instance
        if (complete.botId && complete.botId !== BOT_ID) {
          return; // Completion is for a different bot
        }

        const info = this.activeInvestigations.get(complete.id);
        if (!info) {
          // Already cleaned up by response handler - this is expected
          return;
        }

        // Backup cleanup - just log, don't post redundant messages
        console.log(`[Slack] Completion event for ${complete.id} (backup cleanup)`);
        // Skip posting "Investigation finished" messages - not useful

        // Mark as complete but DON'T delete - keep for follow-ups
        const updatedInfo = { ...info, completedAt: new Date().toISOString() };
        this.activeInvestigations.set(complete.id, updatedInfo);
        // NOTE: Transient UI state - no persistence needed
      }
    );

    // NOTE: We intentionally keep all investigations permanently for:
    // - Pattern recognition (detecting repeating issues)
    // - Knowing if an issue was already investigated/addressed
    // - Building institutional knowledge

    console.log('[Slack] Subscribed to investigation responses');

    // Subscribe to code change coordinator status updates
    const coordinatorTopic = Topics.codeChangeCoordinatorStatusAll();
    console.log(`[Slack] Subscribing to coordinator status: ${coordinatorTopic}`);
    await this.nats.subscribe<CoordinatorStatusUpdate>(
      coordinatorTopic,
      async (update) => {
        console.log(`[Slack] RAW coordinator status received:`, JSON.stringify(update).substring(0, 200));

        // Filter by botId - only process updates for this bot instance
        if (update.botId && update.botId !== BOT_ID) {
          console.log(`[Slack] Skipping coordinator update - botId mismatch: ${update.botId} !== ${BOT_ID}`);
          return;
        }

        console.log(`[Slack] Coordinator status update: ${update.coordinatorId} -> ${update.status} (ticket=${!!update.ticket}, plan=${!!update.plan}, investigationId=${update.investigationId})`);

        // Find the investigation info to get the original thread
        // Try coordinatorId first, then fall back to investigationId (for transitions from investigation mode)
        let info = this.activeInvestigations.get(update.coordinatorId);
        if (!info && update.investigationId) {
          info = this.activeInvestigations.get(update.investigationId);
        }
        if (!info) {
          console.log(`[Slack] No investigation found for coordinator ${update.coordinatorId} or investigation ${update.investigationId}`);
          return;
        }

        // Post status update to original thread based on status
        if (update.status === 'awaiting_approval') {
          // With the new flow, ticket/plan are created on approval
          // Show the plan summary and approval buttons
          let summaryText: string;

          if (update.ticket && update.plan) {
            // Old flow or after approval - we have ticket/plan URLs
            const planLink = update.plan.repoUrl
              ? `<${update.plan.repoUrl}|View in @plans repo>`
              : update.plan.filePath;
            summaryText = [
              `*Implementation Plan Ready*`,
              ``,
              `*Linear Ticket:* <${update.ticket.url}|${update.ticket.identifier}>`,
              `*Full Plan:* ${planLink}`,
              ``,
              `*Summary:*`,
              update.summary || update.plan.summary || 'See plan for details',
            ].join('\n');
          } else {
            // New flow - just show the plan summary, ticket will be created on approval
            summaryText = [
              `*Implementation Plan Ready*`,
              ``,
              `*Summary:*`,
              update.summary || 'Plan is ready for review.',
              ``,
              `Click "Approve & Start" to create Linear ticket and begin implementation.`,
            ].join('\n');
          }

          // Post with approval buttons
          await this.app.client.chat.postMessage({
            channel: info.channel,
            thread_ts: info.threadTs,
            text: summaryText,
            blocks: [
              {
                type: 'section',
                text: {
                  type: 'mrkdwn',
                  text: summaryText,
                },
              },
              {
                type: 'actions',
                elements: [
                  {
                    type: 'button',
                    text: { type: 'plain_text', text: 'Approve & Start', emoji: true },
                    style: 'primary',
                    action_id: 'approve_plan',
                    value: update.coordinatorId,
                  },
                  {
                    type: 'button',
                    text: { type: 'plain_text', text: 'Abort', emoji: true },
                    style: 'danger',
                    action_id: 'reject_plan',
                    value: update.coordinatorId,
                  },
                ],
              },
              {
                type: 'context',
                elements: [
                  {
                    type: 'mrkdwn',
                    text: '_Want to modify the plan? Reply with your changes instead of clicking a button._',
                  },
                ],
              },
            ],
          });

          // Clear repo identification flag now that we've posted the formatted plan
          if (info.isPlanCreation) {
            const lookupId = update.investigationId || update.coordinatorId;
            const updatedInfo = { ...info, isPlanCreation: false };
            this.activeInvestigations.set(lookupId, updatedInfo);
            // NOTE: Transient UI state - no persistence needed
            console.log(`[Slack] Cleared isPlanCreation flag for ${lookupId}`);
          }
        } else {
          let message = '';
          const lookupId = update.investigationId || update.coordinatorId;

          if (update.status === 'executing') {
            // Check if this is multi-model mode with all providers completed (awaiting selection)
            if (update.isMultiModel && update.implementations && !update.selectedProvider) {
              const allCompleted = update.implementations.every(
                impl => impl.status === 'completed' || impl.status === 'failed'
              );

              if (allCompleted) {
                // Skip if comparison already posted
                if (info.planningState === 'comparison_shown') {
                  console.log(`[Slack] Skipping duplicate comparison for ${lookupId}`);
                  return;
                }

                // Build selection buttons for completed implementations with PRs
                const buttons = update.implementations
                  .filter(impl => impl.status === 'completed' && impl.prUrl)
                  .map(impl => ({
                    type: 'button' as const,
                    text: { type: 'plain_text' as const, text: `Select ${impl.provider}`, emoji: true },
                    style: 'primary' as const,
                    action_id: `select_provider_${impl.provider}`,
                    value: update.coordinatorId,
                  }));

                if (buttons.length > 0) {
                  const selectionText = buttons.length > 1
                    ? `Both implementations completed. Select which PR to keep:`
                    : `Select the implementation to keep:`;

                  await this.app.client.chat.postMessage({
                    channel: info.channel,
                    thread_ts: info.threadTs,
                    text: selectionText,
                    blocks: [
                      {
                        type: 'section',
                        text: {
                          type: 'mrkdwn',
                          text: selectionText,
                        },
                      },
                      {
                        type: 'actions',
                        elements: buttons,
                      },
                    ],
                  });
                  // Mark comparison as shown to prevent duplicates
                  const updatedInfo = { ...info, planningState: 'comparison_shown' as const };
                  this.activeInvestigations.set(lookupId, updatedInfo);
                  console.log(`[Slack] Posted multi-model comparison UI for ${update.coordinatorId}`);
                } else {
                  // All implementations failed
                  await this.app.client.chat.postMessage({
                    channel: info.channel,
                    thread_ts: info.threadTs,
                    text: `:x: All implementations failed. Check #agent0-coding for details.`,
                  });
                }
                return; // Don't post additional message
              }
            }

            // Only post "Starting implementation..." once
            if (info.planningState === 'implementing') {
              console.log(`[Slack] Skipping duplicate 'executing' status for ${lookupId}`);
              return;
            }

            // Update planningState to track implementation is in progress
            const updatedInfo = {
              ...info,
              planningState: 'implementing' as const,
              coordinatorId: update.coordinatorId
            };
            this.activeInvestigations.set(lookupId, updatedInfo);
            // NOTE: Transient UI state - no persistence needed
            console.log(`[Slack] Updated planningState to 'implementing' for ${lookupId}`);

            const parts = [`:gear: *Starting implementation...*`];
            if (update.ticket) {
              parts.push(`\n:ticket: *Ticket:* <${update.ticket.url}|${update.ticket.identifier}>`);
            }
            if (update.plan) {
              const planLink = update.plan.repoUrl
                ? `<${update.plan.repoUrl}|View Plan>`
                : update.plan.filePath;
              parts.push(`:page_facing_up: *Plan:* ${planLink}`);
            }
            message = parts.join('\n');
          } else if (update.status === 'completed') {
            // Update planningState to track code change is done
            const updatedInfo = {
              ...info,
              planningState: 'code_change_completed' as const,
              coordinatorId: update.coordinatorId,
              proposedFix: undefined,
            };
            this.activeInvestigations.set(lookupId, updatedInfo);
            // NOTE: Transient UI state - no persistence needed
            console.log(`[Slack] Updated planningState to 'code_change_completed' for ${lookupId}`);

            // Multi-model comparison UI is handled in the 'executing' status handler.
            // Skip here if multi-model awaiting selection.
            if (update.isMultiModel && update.implementations && !update.selectedProvider) {
              console.log(`[Slack] Skipping duplicate comparison in 'completed' handler for ${lookupId}`);
              return;
            }

            // If a provider was selected (final completion after selection), daemon handles summary
            if (update.isMultiModel && update.selectedProvider) {
              return;
            }

            // Only show warning if no PR was raised (success case handled by child agent completion)
            const hasPr = update.childAgents?.some((c: { prUrl?: string }) => c.prUrl);
            if (!hasPr) {
              const repos = update.childAgents?.map((c: { repo: string }) => c.repo).join(', ') || 'unknown';
              message = `:warning: Coding agent for \`${repos}\` completed but no PR was raised. Check #agent0-coding for details.`;
            }
          } else if (update.status === 'aborted') {
            // Update planningState to track abort
            const updatedInfo = {
              ...info,
              planningState: 'aborted' as const,
              coordinatorId: update.coordinatorId
            };
            this.activeInvestigations.set(lookupId, updatedInfo);
            // NOTE: Transient UI state - no persistence needed
            console.log(`[Slack] Updated planningState to 'aborted' for ${lookupId}`);

            message = `:x: Code change aborted.`;
          }

          if (message) {
            await this.app.client.chat.postMessage({
              channel: info.channel,
              thread_ts: info.threadTs,
              text: message,
            });
          }
        }
      }
    );

    console.log('[Slack] Subscribed to code change coordinator status');

    // Subscribe to child agent (coding agent) responses - stream to #agent0-coding
    if (this.config.codingChannelId) {
      const childAgentTopic = Topics.codeChangeChildAgentResponseAll();
      console.log(`[Slack] Subscribing to child agent responses: ${childAgentTopic}`);
      await this.nats.subscribe<ChildAgentResponseChunk>(
        childAgentTopic,
        async (chunk) => {
          // Filter by botId - only process chunks for this bot instance
          if (chunk.botId && chunk.botId !== BOT_ID) {
            return;
          }

          // Use sessionId (coding session ID) or coordinatorId (legacy) - one must be present
          const effectiveSessionId = chunk.sessionId || chunk.coordinatorId;
          if (!effectiveSessionId) {
            console.error(`[Slack] Child agent chunk missing both sessionId and coordinatorId`);
            return;
          }

          // Include provider in threadKey so Claude and Codex get separate threads
          const providerSuffix = chunk.provider ? `:${chunk.provider}` : '';
          const threadKey = `${effectiveSessionId}:${chunk.repo}${providerSuffix}`;
          let threadInfo = this.childAgentThreads.get(threadKey);

          // Fallback: if not found and ID has inv- prefix, try matching by short ID
          // This handles format mismatch: inv-9048eece vs 9048eece-899d-4fad-...
          if (!threadInfo && effectiveSessionId.startsWith('inv-')) {
            const shortId = effectiveSessionId.substring(4); // Remove 'inv-' prefix
            for (const [key, info] of this.childAgentThreads.entries()) {
              if (key.startsWith(shortId) && key.endsWith(`:${chunk.repo}`)) {
                threadInfo = info;
                console.log(`[Slack] Found thread via short ID match: ${key}`);
                break;
              }
            }
          }

          // Recover thread mapping from daemon metadata after bot restart (Option A from plans repo)
          if (!threadInfo && chunk.sessionId) {
            const sessionInfo = await this.lookupSession({ sessionId: chunk.sessionId });
            const recovered = sessionInfo
              ? buildChildAgentThreadFromLookup(sessionInfo, effectiveSessionId, chunk.repo)
              : undefined;
            if (recovered) {
              threadInfo = recovered;
              this.childAgentThreads.set(threadKey, threadInfo);
              this.childAgentThreadsByThread.set(recovered.codingChannelThreadTs, {
                coordinatorId: effectiveSessionId,
                repo: chunk.repo,
              });
              console.log(`[Slack] Recovered thread mapping from session metadata for ${threadKey}`);
            }
          }

          // Debug logging to understand thread lookup
          console.log(`[Slack DEBUG] Child agent chunk: sessionId=${chunk.sessionId}, coordinatorId=${chunk.coordinatorId}, provider=${chunk.provider}, repo=${chunk.repo}, effectiveId=${effectiveSessionId}, threadKey=${threadKey}, hasThreadInfo=${!!threadInfo}, mapSize=${this.childAgentThreads.size}, chunkIndex=${chunk.chunkIndex}`);
          if (!threadInfo && this.childAgentThreads.size > 0) {
            console.log(`[Slack DEBUG] Available keys in childAgentThreads: ${Array.from(this.childAgentThreads.keys()).join(', ')}`);
          }

          // Check if this is a replay session (ID starts with "replay-")
          const isReplaySession = effectiveSessionId.startsWith('replay-');

          // Get original investigation info for linking
          // Try sessionId/coordinatorId first, then investigationId (they may differ for code change sessions)
          let originalInfo = this.activeInvestigations.get(effectiveSessionId);
          if (!originalInfo && chunk.investigationId) {
            originalInfo = this.activeInvestigations.get(chunk.investigationId);
          }
          // Fallback: try matching by short ID prefix (handles inv-XXXXX vs full UUID)
          if (!originalInfo && effectiveSessionId.startsWith('inv-')) {
            const shortId = effectiveSessionId.substring(4);
            for (const [key, info] of this.activeInvestigations.entries()) {
              if (key.startsWith(shortId)) {
                originalInfo = info;
                console.log(`[Slack] Found investigation via short ID match: ${key}`);
                break;
              }
            }
          }
          if (!originalInfo && !isReplaySession && !threadInfo) {
            console.warn(
              `[Slack] Dropping child agent chunk: no thread mapping and no investigation (sessionId=${chunk.sessionId}, coordinatorId=${chunk.coordinatorId}, threadKey=${threadKey})`
            );
            return;
          }

          try {
            // If no thread yet, create one in #agent0-coding
            if (!threadInfo) {
              // Check if thread is already being created (race condition prevention)
              if (this.childAgentThreadsCreating.has(threadKey)) {
                console.log(`[Slack] Thread creation already in progress for ${threadKey}, skipping`);
                return;
              }

              // Mark as creating to prevent duplicate creation
              this.childAgentThreadsCreating.add(threadKey);

              // For replay sessions, extract the original session ID for display
              const displaySessionId = isReplaySession
                ? effectiveSessionId.substring(7)  // strip "replay-" prefix
                : effectiveSessionId;
              const replayLabel = isReplaySession ? ':arrows_counterclockwise: *REPLAY* - ' : '';
              const providerLabel = chunk.provider ? ` (${chunk.provider === 'codex' ? 'Codex' : 'Claude'})` : '';
              console.log(`[Slack] Creating new thread in #agent0-coding for ${chunk.repo}${providerLabel} (session: ${displaySessionId}${isReplaySession ? ' [REPLAY]' : ''})`);

              try {
                // Build ticket info line if available
                const ticketLine = chunk.ticketIdentifier
                  ? chunk.ticketUrl
                    ? `*<${chunk.ticketUrl}|${chunk.ticketIdentifier}>*: ${chunk.ticketTitle || 'Implementation'}`
                    : `*${chunk.ticketIdentifier}*: ${chunk.ticketTitle || 'Implementation'}`
                  : '';

                // Post initial message to create thread
                const initialResult = await this.app.client.chat.postMessage({
                  channel: this.config.codingChannelId!,
                  text: `${replayLabel}:robot_face: *Coding Agent${providerLabel}: ${chunk.repo}*${ticketLine ? `\n${ticketLine}` : ''}\n_Session: \`${displaySessionId}\`_\n\n:hourglass_flowing_sand: Working on implementation...`,
                });

                threadInfo = {
                  coordinatorId: effectiveSessionId,
                  repo: chunk.repo,
                  codingChannelThreadTs: initialResult.ts!,
                  originalChannel: originalInfo?.channel || this.config.codingChannelId!,
                  originalThreadTs: originalInfo?.threadTs || initialResult.ts!,
                  linkPosted: isReplaySession,  // Replay sessions don't need link posting
                };
                this.childAgentThreads.set(threadKey, threadInfo);
                this.childAgentThreadsByThread.set(threadInfo.codingChannelThreadTs, {
                  coordinatorId: effectiveSessionId,
                  repo: chunk.repo,
                });
                // NOTE: Transient UI state - no persistence needed  // Persist for daemon restarts

                // Update session metadata with threadTs so daemon lookup works for follow-ups
                // Use coordinatorId (parent) not effectiveSessionId (which may be the coding session ID)
                try {
                  const updateResult = await this.nats?.request<SessionUpdateRequest, SessionUpdateResponse>(
                    Topics.sessionUpdate(),
                    {
                      parentSessionId: chunk.coordinatorId || effectiveSessionId,
                      repo: chunk.repo,
                      provider: chunk.provider,  // For multi-model: identify correct child agent
                      updates: { slackThreadTs: threadInfo.codingChannelThreadTs, slackChannel: this.config.codingChannelId } as any,
                    }
                  );
                  if (updateResult?.success) {
                    console.log(`[Slack] Updated session metadata with slackThreadTs for ${chunk.coordinatorId || effectiveSessionId}/${chunk.repo}${chunk.provider ? `/${chunk.provider}` : ''}`);
                  } else {
                    console.warn(`[Slack] Failed to update session metadata: ${updateResult?.error}`);
                  }
                } catch (err) {
                  console.warn(`[Slack] Failed to update session metadata via NATS:`, err);
                }

                // Post link in original thread (skip for replay sessions - they have no original thread)
                if (originalInfo && !isReplaySession) {
                  const codingChannelLink = `https://slack.com/archives/${this.config.codingChannelId}/p${initialResult.ts!.replace('.', '')}`;
                  await this.app.client.chat.postMessage({
                    channel: originalInfo.channel,
                    thread_ts: originalInfo.threadTs,
                    text: `:robot_face: *Coding agent${providerLabel} started for \`${chunk.repo}\`*\n:link: <${codingChannelLink}|View progress in #agent0-coding>`,
                  });
                  threadInfo.linkPosted = true;
                  this.childAgentThreads.set(threadKey, threadInfo);
                  console.log(`[Slack] Posted link to coding thread in original thread`);
                }
              } finally {
                // Clear the creating flag
                this.childAgentThreadsCreating.delete(threadKey);
              }
            }

            // Post chunk to the thread in #agent0-coding
            if (chunk.chunk && chunk.chunk.trim()) {
              const prefix = chunk.chunkType === 'error' ? ':x: ' : '';
              await this.app.client.chat.postMessage({
                channel: this.config.codingChannelId!,
                thread_ts: threadInfo.codingChannelThreadTs,
                text: `${prefix}${chunk.chunk}`,
              });
            }

            // If complete, edit "Following up..." to "Followup complete"
            if (chunk.isComplete) {
              console.log(`[Slack] Child agent ${chunk.repo} completed`);
              const completionEmoji = chunk.chunkType === 'error' ? ':x:' : ':white_check_mark:';
              const completionText = chunk.chunkType === 'error' ? 'Followup failed' : 'Followup complete';

              // Edit the "Following up..." message if we have it
              const followupMsgTs = this.childAgentFollowupMessages.get(threadKey);
              if (followupMsgTs) {
                try {
                  await this.app.client.chat.update({
                    channel: this.config.codingChannelId!,
                    ts: followupMsgTs,
                    text: `${completionEmoji} ${completionText}`,
                  });
                } catch (e) {
                  // Message may have been deleted, ignore
                }
                this.childAgentFollowupMessages.delete(threadKey);
              }

              // Post PR URL back to the original investigation thread
              if (chunk.prUrl && threadInfo.originalChannel && threadInfo.originalThreadTs) {
                const completionProviderLabel = chunk.provider ? ` (${chunk.provider.charAt(0).toUpperCase() + chunk.provider.slice(1)})` : '';
                const prMessage = chunk.chunkType === 'error'
                  ? `:x: Coding agent${completionProviderLabel} for \`${chunk.repo}\` failed`
                  : `:white_check_mark: Coding agent${completionProviderLabel} for \`${chunk.repo}\` completed\n:link: <${chunk.prUrl}|View Pull Request>`;
                await this.app.client.chat.postMessage({
                  channel: threadInfo.originalChannel,
                  thread_ts: threadInfo.originalThreadTs,
                  text: prMessage,
                });
                console.log(`[Slack] Posted PR URL to original investigation thread: ${chunk.prUrl}`);
              }

              // Keep thread tracking for follow-up responses
            }
          } catch (err) {
            console.error(`[Slack] Failed to post child agent response:`, err);
          }
        }
      );
      console.log('[Slack] Subscribed to child agent responses');
    }
  }

  private findInvestigationByThread(
    channel: string,
    threadTs: string | undefined
  ): string | null {
    if (!threadTs) return null;
    for (const [id, info] of this.activeInvestigations) {
      if (info.channel === channel && info.threadTs === threadTs) {
        return id;
      }
    }
    return null;
  }

  // Get all past investigations (for pattern recognition / knowledge building)
  public getInvestigationHistory(): Map<string, InvestigationInfo> {
    return this.activeInvestigations;
  }

  private buildInvestigationModal(): any {
    return {
      type: 'modal',
      callback_id: 'investigation_modal',
      title: {
        type: 'plain_text',
        text: 'Start Investigation',
      },
      submit: {
        type: 'plain_text',
        text: 'Investigate',
      },
      blocks: [
        {
          type: 'input',
          block_id: 'app_select',
          element: {
            type: 'static_select',
            action_id: 'app_choice',
            placeholder: {
              type: 'plain_text',
              text: 'Select application',
            },
            options: [
              { text: { type: 'plain_text', text: 'Live API' }, value: 'live-api' },
              { text: { type: 'plain_text', text: 'Live Web' }, value: 'live-web' },
              { text: { type: 'plain_text', text: 'Collect Web' }, value: 'collect-web' },
              { text: { type: 'plain_text', text: 'Unified Seller Tools' }, value: 'unified-seller-tools' },
              { text: { type: 'plain_text', text: 'Data dbt Airflow' }, value: 'data-dbt-airflow' },
              { text: { type: 'plain_text', text: 'Live OS' }, value: 'live-os' },
              { text: { type: 'plain_text', text: 'Back Office' }, value: 'back-office' },
              { text: { type: 'plain_text', text: 'PWCC (Collect)' }, value: 'pwcc' },
              { text: { type: 'plain_text', text: 'Product Sync' }, value: 'product-sync-service' },
              { text: { type: 'plain_text', text: 'Umbrella' }, value: 'umbrella' },
              { text: { type: 'plain_text', text: 'iOS App' }, value: 'fanatics-live-ios' },
              { text: { type: 'plain_text', text: 'Android App' }, value: 'fanatics-live-android' },
              { text: { type: 'plain_text', text: 'Sensu (DS)' }, value: 'sensu' },
              { text: { type: 'plain_text', text: 'All' }, value: 'all' },
            ],
          },
          label: {
            type: 'plain_text',
            text: 'Application',
          },
        },
        {
          type: 'input',
          block_id: 'prompt_input',
          element: {
            type: 'plain_text_input',
            action_id: 'prompt',
            multiline: true,
            placeholder: {
              type: 'plain_text',
              text: 'Describe the issue you want to investigate...',
            },
          },
          label: {
            type: 'plain_text',
            text: 'Issue Description',
          },
        },
        {
          type: 'input',
          block_id: 'context_input',
          optional: true,
          element: {
            type: 'plain_text_input',
            action_id: 'context',
            multiline: true,
            placeholder: {
              type: 'plain_text',
              text: 'Stream ID, order ID, user email, error message, time range...',
            },
          },
          label: {
            type: 'plain_text',
            text: 'Additional Context (optional)',
          },
        },
      ],
    };
  }

  async stop(): Promise<void> {
    console.log('[Slack] Shutting down...');
    // Stop heartbeat monitoring
    if (this.heartbeatCheckInterval) {
      clearInterval(this.heartbeatCheckInterval);
      this.heartbeatCheckInterval = null;
    }
    await this.app.stop();
    // Note: coordinator runs in daemon - no local shutdown needed
    if (this.nats) {
      await this.nats.disconnect();
    }
    console.log('[Slack] Shutdown complete');
  }
}

// Validate required environment variables are set (fail fast if docker-start.sh wasn't run)
function validateRequiredEnvVars(): void {
  const suffix = BOT_ID === 'default' ? '' : `_${BOT_ID.toUpperCase()}`;
  const required = [
    // Slack credentials (per-bot)
    `SLACK_BOT_TOKEN${suffix}`,
    `SLACK_SIGNING_SECRET${suffix}`,
    `SLACK_APP_TOKEN${suffix}`,
    // Channel IDs
    'AGENT0_AUTHORIZATION_CHANNEL_ID',
    'AGENT0_CODING_CHANNEL_ID',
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
      'secrets.local.ejson', // Local secrets
      'secrets.ejson',       // Shared secrets
    ],
    required: [], // Don't require specific vars - we check below based on BOT_ID
  });

  // Support multiple bot instances with BOT_ID suffix
  // BOT_ID=default -> SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET, SLACK_APP_TOKEN
  // BOT_ID=bot2    -> SLACK_BOT_TOKEN_BOT2, SLACK_SIGNING_SECRET_BOT2, SLACK_APP_TOKEN_BOT2
  const suffix = BOT_ID === 'default' ? '' : `_${BOT_ID.toUpperCase()}`;
  const botToken = process.env[`SLACK_BOT_TOKEN${suffix}`]!;
  const signingSecret = process.env[`SLACK_SIGNING_SECRET${suffix}`]!;
  const appToken = process.env[`SLACK_APP_TOKEN${suffix}`]!;

  // Check for --dry-run flag (e2e testing mode - logs instead of posting to Slack)
  const dryRun = process.argv.includes('--dry-run');
  if (dryRun) {
    console.log('[Slack] DRY-RUN mode enabled via --dry-run flag');
  }

  console.log(`[Slack] Starting bot instance: ${BOT_ID}`);

  const config: SlackBotConfig = {
    botToken,
    signingSecret,
    appToken,
    natsUrl: process.env.NATS_URL,
    natsCredentials: process.env.NATS_CREDENTIALS,
    codingChannelId: process.env.AGENT0_CODING_CHANNEL_ID,
    adminChannelId: process.env.AGENT0_ADMIN_CHANNEL_ID,
    linearTeamId: process.env.LINEAR_TEAM_ID,
    plansRepoPath: process.env.PLANS_REPO_PATH, // Defaults to ../plans in coordinator
    dryRun,
  };

  const bot = new Agent0SlackBot(config);

  process.on('SIGINT', () => bot.stop());
  process.on('SIGTERM', () => bot.stop());

  await bot.start();
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});

export { Agent0SlackBot };
