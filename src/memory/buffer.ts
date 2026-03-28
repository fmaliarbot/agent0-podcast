/**
 * Message Buffer
 *
 * Accumulates Slack messages for periodic summarization.
 * Handles both incident channels (buffer by channel) and
 * non-incident channels (buffer by thread).
 */

import type { SlackMessage } from './types';

// =============================================================================
// Types
// =============================================================================

export interface BufferedChannel {
  channelId: string;
  channelName: string;
  isIncident: boolean;
  messages: SlackMessage[];
  threads: Map<string, BufferedThread>; // thread_ts -> thread messages
  nonThreadedMessages: SlackMessage[]; // Messages not in any thread
  lastActivityTs: string;
}

export interface BufferedThread {
  threadTs: string;
  channelId: string;
  channelName: string;
  messages: SlackMessage[];
  lastActivityTs: string;
}

export interface ConversationCluster {
  id: string;
  channelId: string;
  channelName: string;
  messages: SlackMessage[];
  startTs: string;
  endTs: string;
  participants: Set<string>;
}

// =============================================================================
// MessageBuffer Class
// =============================================================================

export class MessageBuffer {
  private channels: Map<string, BufferedChannel> = new Map();
  private incidentPatterns: RegExp[];

  constructor(incidentChannelPatterns: string[] = ['inc-*', 'incident-*', 'outage-*']) {
    this.incidentPatterns = incidentChannelPatterns.map((pattern) => {
      // Convert glob pattern to regex
      const regexStr = pattern.replace(/\*/g, '.*').replace(/\?/g, '.');
      return new RegExp(`^${regexStr}$`);
    });
  }

  /**
   * Check if a channel name matches incident patterns
   */
  isIncidentChannel(channelName: string): boolean {
    return this.incidentPatterns.some((pattern) => pattern.test(channelName));
  }

  /**
   * Update incident patterns (e.g., from config reload)
   */
  setIncidentPatterns(patterns: string[]): void {
    this.incidentPatterns = patterns.map((pattern) => {
      const regexStr = pattern.replace(/\*/g, '.*').replace(/\?/g, '.');
      return new RegExp(`^${regexStr}$`);
    });
  }

  /**
   * Add a message to the buffer
   */
  addMessage(
    channelId: string,
    channelName: string,
    message: SlackMessage,
    threadTs?: string
  ): void {
    // Get or create channel buffer
    let channel = this.channels.get(channelId);
    if (!channel) {
      channel = {
        channelId,
        channelName,
        isIncident: this.isIncidentChannel(channelName),
        messages: [],
        threads: new Map(),
        nonThreadedMessages: [],
        lastActivityTs: message.ts,
      };
      this.channels.set(channelId, channel);
    }

    // Update last activity
    if (message.ts > channel.lastActivityTs) {
      channel.lastActivityTs = message.ts;
    }

    // For incident channels, just add to main messages array
    if (channel.isIncident) {
      channel.messages.push(message);
      return;
    }

    // For non-incident channels, organize by thread
    if (threadTs) {
      // Message belongs to a thread
      let thread = channel.threads.get(threadTs);
      if (!thread) {
        thread = {
          threadTs,
          channelId,
          channelName,
          messages: [],
          lastActivityTs: message.ts,
        };
        channel.threads.set(threadTs, thread);
      }
      thread.messages.push(message);
      if (message.ts > thread.lastActivityTs) {
        thread.lastActivityTs = message.ts;
      }
    } else if (message.thread_ts) {
      // This message starts a thread or is in a thread
      const ts = message.thread_ts;
      let thread = channel.threads.get(ts);
      if (!thread) {
        thread = {
          threadTs: ts,
          channelId,
          channelName,
          messages: [],
          lastActivityTs: message.ts,
        };
        channel.threads.set(ts, thread);
      }
      thread.messages.push(message);
      if (message.ts > thread.lastActivityTs) {
        thread.lastActivityTs = message.ts;
      }
    } else {
      // Non-threaded message
      channel.nonThreadedMessages.push(message);
    }
  }

  /**
   * Get all incident channels with buffered messages
   */
  getIncidentChannels(): BufferedChannel[] {
    return Array.from(this.channels.values()).filter(
      (ch) => ch.isIncident && ch.messages.length > 0
    );
  }

  /**
   * Get all threads from non-incident channels with buffered messages
   */
  getNonIncidentThreads(): BufferedThread[] {
    const threads: BufferedThread[] = [];
    for (const channel of this.channels.values()) {
      if (!channel.isIncident) {
        for (const thread of channel.threads.values()) {
          if (thread.messages.length > 0) {
            threads.push(thread);
          }
        }
      }
    }
    return threads;
  }

  /**
   * Get non-threaded messages from non-incident channels, clustered into conversations
   */
  getNonThreadedConversations(
    maxGapMinutes: number = 30,
    minMessages: number = 2
  ): ConversationCluster[] {
    const clusters: ConversationCluster[] = [];

    for (const channel of this.channels.values()) {
      if (channel.isIncident || channel.nonThreadedMessages.length === 0) {
        continue;
      }

      // Sort messages by timestamp
      const messages = [...channel.nonThreadedMessages].sort((a, b) =>
        a.ts.localeCompare(b.ts)
      );

      // Cluster by time gaps and participant continuity
      const channelClusters = this.clusterMessages(
        messages,
        channel.channelId,
        channel.channelName,
        maxGapMinutes,
        minMessages
      );

      clusters.push(...channelClusters);
    }

    return clusters;
  }

  /**
   * Cluster messages into conversations based on time gaps and participants
   */
  private clusterMessages(
    messages: SlackMessage[],
    channelId: string,
    channelName: string,
    maxGapMinutes: number,
    minMessages: number
  ): ConversationCluster[] {
    if (messages.length === 0) return [];

    const clusters: ConversationCluster[] = [];
    let currentCluster: ConversationCluster = {
      id: `${channelId}-${messages[0].ts}`,
      channelId,
      channelName,
      messages: [messages[0]],
      startTs: messages[0].ts,
      endTs: messages[0].ts,
      participants: new Set([messages[0].user]),
    };

    for (let i = 1; i < messages.length; i++) {
      const msg = messages[i];
      const prevMsg = messages[i - 1];

      // Calculate time gap in minutes
      const gap = (parseFloat(msg.ts) - parseFloat(prevMsg.ts)) / 60;

      // Check if this message should start a new cluster
      const shouldSplit =
        gap > maxGapMinutes ||
        // Also split if participants completely change (no overlap)
        (currentCluster.participants.size >= 2 &&
          !currentCluster.participants.has(msg.user) &&
          gap > 10); // Smaller gap threshold for participant change

      if (shouldSplit) {
        // Save current cluster if it meets minimum
        if (currentCluster.messages.length >= minMessages) {
          clusters.push(currentCluster);
        }
        // Start new cluster
        currentCluster = {
          id: `${channelId}-${msg.ts}`,
          channelId,
          channelName,
          messages: [msg],
          startTs: msg.ts,
          endTs: msg.ts,
          participants: new Set([msg.user]),
        };
      } else {
        // Add to current cluster
        currentCluster.messages.push(msg);
        currentCluster.endTs = msg.ts;
        currentCluster.participants.add(msg.user);
      }
    }

    // Don't forget the last cluster
    if (currentCluster.messages.length >= minMessages) {
      clusters.push(currentCluster);
    }

    return clusters;
  }

  /**
   * Associate non-threaded messages with nearby threads if they seem related
   */
  associateMessagesWithThreads(
    maxMinutes: number = 15
  ): Map<string, SlackMessage[]> {
    const associations = new Map<string, SlackMessage[]>();

    for (const channel of this.channels.values()) {
      if (channel.isIncident) continue;

      const threads = Array.from(channel.threads.values());
      const remainingNonThreaded: SlackMessage[] = [];

      for (const msg of channel.nonThreadedMessages) {
        const msgTs = parseFloat(msg.ts);
        let associated = false;

        // Find the closest thread within the time window
        for (const thread of threads) {
          const threadStart = parseFloat(thread.threadTs);
          const threadEnd = parseFloat(thread.lastActivityTs);

          // Check if message is within time window of thread activity
          const minDiff = Math.min(
            Math.abs(msgTs - threadStart),
            Math.abs(msgTs - threadEnd)
          ) / 60;

          if (minDiff <= maxMinutes) {
            // Check for participant overlap or mentions
            const threadParticipants = new Set(thread.messages.map((m) => m.user));
            const hasMention = thread.messages.some(
              (m) => m.text.includes(`<@${msg.user}>`) || msg.text.includes(`<@${m.user}>`)
            );

            if (threadParticipants.has(msg.user) || hasMention) {
              // Associate with this thread
              const key = `${channel.channelId}-${thread.threadTs}`;
              const existing = associations.get(key) || [];
              existing.push(msg);
              associations.set(key, existing);
              associated = true;
              break;
            }
          }
        }

        if (!associated) {
          remainingNonThreaded.push(msg);
        }
      }

      // Update non-threaded messages to only include unassociated ones
      channel.nonThreadedMessages = remainingNonThreaded;
    }

    return associations;
  }

  /**
   * Clear messages for a specific channel (after processing)
   */
  clearChannel(channelId: string): void {
    const channel = this.channels.get(channelId);
    if (channel) {
      channel.messages = [];
      channel.threads.clear();
      channel.nonThreadedMessages = [];
    }
  }

  /**
   * Clear a specific thread (after processing)
   */
  clearThread(channelId: string, threadTs: string): void {
    const channel = this.channels.get(channelId);
    if (channel) {
      channel.threads.delete(threadTs);
    }
  }

  /**
   * Clear all buffers
   */
  clearAll(): void {
    this.channels.clear();
  }

  /**
   * Get buffer statistics
   */
  getStats(): {
    channelCount: number;
    incidentChannels: number;
    threadCount: number;
    totalMessages: number;
  } {
    let incidentChannels = 0;
    let threadCount = 0;
    let totalMessages = 0;

    for (const channel of this.channels.values()) {
      if (channel.isIncident) {
        incidentChannels++;
        totalMessages += channel.messages.length;
      } else {
        threadCount += channel.threads.size;
        for (const thread of channel.threads.values()) {
          totalMessages += thread.messages.length;
        }
        totalMessages += channel.nonThreadedMessages.length;
      }
    }

    return {
      channelCount: this.channels.size,
      incidentChannels,
      threadCount,
      totalMessages,
    };
  }
}
