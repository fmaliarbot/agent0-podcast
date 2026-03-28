/**
 * Memory Ingester
 *
 * Event-driven ingestion of Slack incidents and investigations.
 * - Investigations: ingested once when agent0 session completes
 * - Incidents: debounced ingestion after activity settles
 */

import * as fs from 'fs';
import * as path from 'path';
import type {
  SlackChannel,
  SlackMessage,
  IncidentFrontmatter,
  InvestigationFrontmatter,
  RawSlackData,
  MemoryConfig,
} from './types';
import { getMemoryConfig, loadMemoryConfigFile, matchesIncidentPattern } from './types';
import { writeMarkdownWithFrontmatter } from './markdown';
import { qmdUpdate, qmdEmbed, isEmbedEnabled } from './qmd';
import { Summarizer } from './summarizer';

// =============================================================================
// Types
// =============================================================================

export interface SlackClient {
  conversations: {
    list: (options: {
      types?: string;
      limit?: number;
    }) => Promise<{ ok: boolean; channels?: SlackChannel[] }>;
    history: (options: {
      channel: string;
      oldest?: string;
      limit?: number;
    }) => Promise<{ ok: boolean; messages?: SlackMessage[] }>;
    replies: (options: {
      channel: string;
      ts: string;
    }) => Promise<{ ok: boolean; messages?: SlackMessage[] }>;
    info: (options: {
      channel: string;
    }) => Promise<{ ok: boolean; channel?: SlackChannel }>;
  };
}

export interface IngesterOptions {
  config?: MemoryConfig;
  slackClient: SlackClient;
  /** CLI runner for summarization (defaults to createRunner()) */
  runner?: import('../daemon/runners/types').ICLIRunner;
  debounceMs?: number; // How long to wait after last message before ingesting incident
}

const DEFAULT_DEBOUNCE_MS = 10 * 60 * 1000; // 10 minutes

// =============================================================================
// Helper Functions
// =============================================================================

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
}

function extractPeopleFromMessages(messages: SlackMessage[]): string[] {
  const users = new Set<string>();
  for (const msg of messages) {
    if (msg.user) {
      users.add(msg.user);
    }
  }
  return Array.from(users);
}

function buildSlackLink(channel: string, ts: string, threadTs?: string): string {
  const tsForLink = ts.replace('.', '');
  const baseLink = `https://slack.com/archives/${channel}/p${tsForLink}`;
  if (threadTs) {
    return `${baseLink}?thread_ts=${threadTs}`;
  }
  return baseLink;
}

// =============================================================================
// Ingester Class
// =============================================================================

export class MemoryIngester {
  private config: MemoryConfig;
  private slack: SlackClient;
  private summarizer: Summarizer;
  private debounceMs: number;

  // Debounce timers for incident channels
  private incidentDebounceTimers: Map<string, NodeJS.Timeout> = new Map();

  // Track which incidents/investigations have been ingested
  private ingestedIncidents: Set<string> = new Set();
  private ingestedInvestigations: Set<string> = new Set();

  // Tracked investigation threads (for poll-based usage)
  private trackedThreads: Map<string, { channel: string; threadTs: string }> = new Map();

  constructor(options: IngesterOptions) {
    this.config = options.config || getMemoryConfig();
    this.slack = options.slackClient;
    this.summarizer = new Summarizer({
      runner: options.runner,
    });
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;

    // Ensure directories exist
    this.ensureDirectories();
  }

  private ensureDirectories(): void {
    // All slack memories go in the slack/ subdirectory
    const dirs = [
      path.join(this.config.memoryPath, 'slack', 'incidents'),
      path.join(this.config.memoryPath, 'slack', 'investigations'),
      path.join(this.config.memoryPath, 'slack', 'raw', 'incidents'),
      path.join(this.config.memoryPath, 'slack', 'raw', 'investigations'),
    ];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
  }

  // ===========================================================================
  // Event Handlers
  // ===========================================================================

  /**
   * Call this when an investigation (agent0 session) completes.
   * Ingests immediately since the investigation is done.
   */
  async onInvestigationComplete(channel: string, threadTs: string): Promise<string | null> {
    const key = `${channel}:${threadTs}`;

    // Skip if already ingested
    if (this.ingestedInvestigations.has(key)) {
      console.log(`Investigation ${key} already ingested, skipping`);
      return null;
    }

    try {
      const filePath = await this.ingestInvestigation(channel, threadTs);
      if (filePath) {
        this.ingestedInvestigations.add(key);
        await this.updateIndex();
      }
      return filePath;
    } catch (err) {
      console.error(`Failed to ingest investigation ${key}:`, err);
      return null;
    }
  }

  /**
   * Call this when a message is posted to an incident channel.
   * Uses debouncing - waits for activity to settle before ingesting.
   */
  onIncidentMessage(channelId: string, channelName?: string): void {
    // Check if this looks like an incident channel
    const name = channelName || channelId;
    if (!matchesIncidentPattern(name, this.config.incidentChannelPatterns)) {
      return;
    }

    // Clear existing debounce timer
    const existingTimer = this.incidentDebounceTimers.get(channelId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    // Set new debounce timer
    const timer = setTimeout(async () => {
      this.incidentDebounceTimers.delete(channelId);
      try {
        await this.ingestIncidentChannel(channelId);
        await this.updateIndex();
      } catch (err) {
        console.error(`Failed to ingest incident channel ${channelId}:`, err);
      }
    }, this.debounceMs);

    this.incidentDebounceTimers.set(channelId, timer);
    console.log(`Incident ${channelId} marked dirty, will ingest after ${this.debounceMs / 1000}s of quiet`);
  }

  /**
   * Call this when an incident channel is archived or marked resolved.
   * Ingests immediately since the incident is done.
   */
  async onIncidentResolved(channelId: string): Promise<string | null> {
    // Cancel any pending debounce
    const existingTimer = this.incidentDebounceTimers.get(channelId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.incidentDebounceTimers.delete(channelId);
    }

    try {
      const filePath = await this.ingestIncidentChannel(channelId);
      if (filePath) {
        await this.updateIndex();
      }
      return filePath;
    } catch (err) {
      console.error(`Failed to ingest resolved incident ${channelId}:`, err);
      return null;
    }
  }

  // ===========================================================================
  // Incident Ingestion
  // ===========================================================================

  /**
   * Ingest an incident channel by ID
   */
  async ingestIncidentChannel(channelId: string): Promise<string | null> {
    // Get channel info
    let channelInfo: SlackChannel;
    try {
      const result = await this.slack.conversations.info({ channel: channelId });
      if (!result.ok || !result.channel) {
        console.error(`Could not get info for channel ${channelId}`);
        return null;
      }
      channelInfo = result.channel;
    } catch (err) {
      console.error(`Failed to get channel info for ${channelId}:`, err);
      return null;
    }

    return this.ingestIncident(channelInfo);
  }

  /**
   * Ingest a single incident channel
   */
  async ingestIncident(channel: SlackChannel): Promise<string | null> {
    // Fetch all messages from the channel
    let messages: SlackMessage[] = [];
    try {
      const result = await this.slack.conversations.history({
        channel: channel.id,
        limit: 500,
      });

      if (!result.ok || !result.messages) {
        return null;
      }

      // Messages come in reverse chronological order, reverse them
      messages = [...result.messages].reverse();
    } catch (err) {
      console.error(`Failed to fetch messages for ${channel.name}:`, err);
      return null;
    }

    if (messages.length === 0) {
      return null;
    }

    // Summarize with LLM
    const summary = await this.summarizer.summarizeIncident(messages);

    // Build frontmatter
    const firstTs = messages[0].ts;
    const lastTs = messages[messages.length - 1].ts;
    const frontmatter: IncidentFrontmatter = {
      type: 'incident',
      channel: channel.name,
      started: new Date(parseFloat(firstTs) * 1000).toISOString(),
      updated: new Date(parseFloat(lastTs) * 1000).toISOString(),
      people: extractPeopleFromMessages(messages),
      status: summary.resolution ? 'resolved' : 'active',
      slack_link: buildSlackLink(channel.id, firstTs),
    };

    // Build content
    const contentParts = [`# ${summary.title}`, '', summary.summary, ''];

    if (summary.errorPatterns && summary.errorPatterns.length > 0) {
      contentParts.push('## Error Patterns', '');
      for (const pattern of summary.errorPatterns) {
        contentParts.push(`- \`${pattern}\``);
      }
      contentParts.push('');
    }

    if (summary.resolution) {
      contentParts.push('## Resolution', '', summary.resolution, '');
    }

    if (summary.keyMessages && summary.keyMessages.length > 0) {
      contentParts.push('## Key Messages', '');
      for (const msg of summary.keyMessages) {
        contentParts.push(`> ${msg}`, '');
      }
    }

    const content = contentParts.join('\n');

    // Write markdown file (in slack/ subdirectory)
    const filename = `${slugify(channel.name)}.md`;
    const filePath = path.join(this.config.memoryPath, 'slack', 'incidents', filename);
    await writeMarkdownWithFrontmatter(filePath, frontmatter, content);

    // Store raw JSON if configured
    if (this.config.storeRaw) {
      const rawData: RawSlackData = {
        channel,
        messages,
        fetchedAt: new Date().toISOString(),
      };
      const rawPath = path.join(
        this.config.memoryPath,
        'slack',
        'raw',
        'incidents',
        `${slugify(channel.name)}.json`
      );
      fs.writeFileSync(rawPath, JSON.stringify(rawData, null, 2));
    }

    console.log(`Ingested incident: ${channel.name} -> ${filePath}`);
    return filePath;
  }

  // ===========================================================================
  // Investigation Ingestion
  // ===========================================================================

  /**
   * Ingest a single investigation thread
   */
  async ingestInvestigation(channel: string, threadTs: string): Promise<string | null> {
    // Fetch thread messages
    let messages: SlackMessage[] = [];
    try {
      const result = await this.slack.conversations.replies({
        channel,
        ts: threadTs,
      });

      if (!result.ok || !result.messages) {
        return null;
      }

      messages = result.messages;
    } catch (err) {
      console.error(`Failed to fetch thread ${threadTs}:`, err);
      return null;
    }

    if (messages.length === 0) {
      return null;
    }

    // Summarize with LLM
    const summary = await this.summarizer.summarizeInvestigation(messages);

    // Build frontmatter
    const firstMessage = messages[0];
    const dateStr = new Date(parseFloat(threadTs) * 1000).toISOString().split('T')[0];
    const frontmatter: InvestigationFrontmatter = {
      type: 'investigation',
      thread_ts: threadTs,
      channel,
      date: dateStr,
      requested_by: firstMessage.user,
      slack_link: buildSlackLink(channel, threadTs),
    };

    // Build content
    const contentParts = [
      `# ${summary.title}`,
      '',
      `## Question`,
      '',
      summary.question,
      '',
      '## Findings',
      '',
    ];

    for (const finding of summary.findings) {
      contentParts.push(`- ${finding}`);
    }
    contentParts.push('');

    if (summary.filesExamined && summary.filesExamined.length > 0) {
      contentParts.push('## Files Examined', '');
      for (const file of summary.filesExamined) {
        contentParts.push(`- \`${file}\``);
      }
      contentParts.push('');
    }

    const content = contentParts.join('\n');

    // Write markdown file (in slack/ subdirectory)
    const filename = `${dateStr.replace(/-/g, '')}-${slugify(summary.title)}.md`;
    const filePath = path.join(this.config.memoryPath, 'slack', 'investigations', filename);
    await writeMarkdownWithFrontmatter(filePath, frontmatter, content);

    // Store raw JSON if configured
    if (this.config.storeRaw) {
      const rawData: RawSlackData = {
        channel: { id: channel, name: channel, is_member: true },
        messages,
        fetchedAt: new Date().toISOString(),
      };
      const rawPath = path.join(
        this.config.memoryPath,
        'slack',
        'raw',
        'investigations',
        `${dateStr.replace(/-/g, '')}-${threadTs.replace('.', '-')}.json`
      );
      fs.writeFileSync(rawPath, JSON.stringify(rawData, null, 2));
    }

    console.log(`Ingested investigation: ${channel}/${threadTs} -> ${filePath}`);
    return filePath;
  }

  // ===========================================================================
  // Index Management
  // ===========================================================================

  /**
   * Update QMD index after ingestion
   */
  async updateIndex(): Promise<void> {
    try {
      await qmdUpdate(this.config.qmdCollectionName);
      if (isEmbedEnabled()) {
        await qmdEmbed(this.config.qmdCollectionName);
      }
      console.log(`Updated QMD index: ${this.config.qmdCollectionName}`);
    } catch (err) {
      console.error('Failed to update QMD index:', err);
    }
  }

  // ===========================================================================
  // Utilities
  // ===========================================================================

  /**
   * Check if a channel name matches the configured incident patterns
   */
  isIncidentChannel(channelName: string): boolean {
    return matchesIncidentPattern(channelName, this.config.incidentChannelPatterns);
  }

  /**
   * Get currently configured incident channel patterns
   */
  getIncidentChannelPatterns(): string[] {
    return [...this.config.incidentChannelPatterns];
  }

  /**
   * Reload incident channel patterns from config file
   * Call this to pick up changes without restarting
   */
  reloadConfig(): void {
    const configFile = loadMemoryConfigFile(this.config.memoryPath);
    if (configFile?.incidentChannelPatterns) {
      this.config.incidentChannelPatterns = configFile.incidentChannelPatterns;
      console.log(`Reloaded incident patterns: ${this.config.incidentChannelPatterns.join(', ')}`);
    }
  }

  /**
   * Get count of pending incident debounces
   */
  getPendingIncidentCount(): number {
    return this.incidentDebounceTimers.size;
  }

  /**
   * Cancel all pending debounce timers (for cleanup)
   */
  cancelAllPending(): void {
    for (const timer of this.incidentDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.incidentDebounceTimers.clear();
  }

  /**
   * Force flush all pending incidents (ingest immediately)
   */
  async flushPending(): Promise<void> {
    const channelIds = Array.from(this.incidentDebounceTimers.keys());
    this.cancelAllPending();

    for (const channelId of channelIds) {
      try {
        await this.ingestIncidentChannel(channelId);
      } catch (err) {
        console.error(`Failed to flush incident ${channelId}:`, err);
      }
    }

    if (channelIds.length > 0) {
      await this.updateIndex();
    }
  }

  // ===========================================================================
  // Backward-Compatible Methods (for poll-based usage and testing)
  // ===========================================================================

  /**
   * Track an investigation thread for polling
   * @deprecated Use onInvestigationComplete() for event-driven ingestion
   */
  trackThread(channel: string, threadTs: string): void {
    const key = `${channel}:${threadTs}`;
    this.trackedThreads.set(key, { channel, threadTs });
    console.log(`Tracking thread: ${key}`);
  }

  /**
   * Poll for new content (discovers incident channels and processes tracked threads)
   * @deprecated Use event-driven methods instead (onIncidentMessage, onInvestigationComplete)
   * @returns Statistics about ingested content
   */
  async poll(): Promise<{ incidents: number; investigations: number }> {
    let incidentCount = 0;
    let investigationCount = 0;

    // Discover and process incident channels
    try {
      const listResult = await this.slack.conversations.list({ types: 'public_channel', limit: 200 });
      if (listResult.ok && listResult.channels) {
        for (const channel of listResult.channels) {
          if (this.isIncidentChannel(channel.name) && channel.is_member) {
            const filePath = await this.ingestIncident(channel);
            if (filePath) incidentCount++;
          }
        }
      }
    } catch (err) {
      console.error('Failed to list channels for polling:', err);
    }

    // Process tracked investigation threads
    for (const { channel, threadTs } of this.trackedThreads.values()) {
      const filePath = await this.onInvestigationComplete(channel, threadTs);
      if (filePath) investigationCount++;
    }

    // Update index if any content was ingested
    if (incidentCount > 0 || investigationCount > 0) {
      await this.updateIndex();
    }

    return { incidents: incidentCount, investigations: investigationCount };
  }

  /**
   * Stop any scheduled polling (alias for cancelAllPending)
   * @deprecated Use cancelAllPending() instead
   */
  stopPolling(): void {
    this.cancelAllPending();
  }
}

/**
 * Create an ingester with default options
 */
export function createIngester(options: IngesterOptions): MemoryIngester {
  return new MemoryIngester(options);
}
