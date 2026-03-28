/**
 * Memory Responder
 *
 * Searches memory using QMD and formats results for Slack and LLM consumption.
 */

import * as fs from 'fs';
import type {
  MemoryConfig,
  MemoryResponse,
  QmdResult,
} from './types';
import { getMemoryConfig } from './types';
import { qmdSearch, isQmdAvailable } from './qmd';

/**
 * Read the full contents of a memory file.
 * Returns undefined if the file can't be read.
 */
function readMemoryFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return undefined;
  }
}

// =============================================================================
// Types
// =============================================================================

export interface SlackPostClient {
  chat: {
    postMessage: (options: {
      channel: string;
      thread_ts?: string;
      text: string;
      blocks?: unknown[];
    }) => Promise<{ ok: boolean; error?: string }>;
  };
}

export interface ResponderOptions {
  config?: MemoryConfig;
  slackClient?: SlackPostClient;
}

// =============================================================================
// Responder Class
// =============================================================================

export class MemoryResponder {
  private config: MemoryConfig;
  private slack: SlackPostClient | null;

  constructor(options: ResponderOptions = {}) {
    this.config = options.config || getMemoryConfig();
    this.slack = options.slackClient || null;
  }

  /**
   * Search memories for a given query.
   * Returns raw QMD results — no file parsing, no enrichment.
   */
  async search(query: string): Promise<QmdResult[]> {
    try {
      const results = await qmdSearch({
        query,
        collection: this.config.qmdCollectionName,
        collectionPath: this.config.memoryPath,
        maxResults: this.config.maxResults * 2, // Fetch extra to filter
      });

      // Filter by confidence threshold
      const filtered = results.filter(
        (r) => r.score >= this.config.confidenceThreshold
      );

      // Limit to maxResults
      return filtered.slice(0, this.config.maxResults);
    } catch (err) {
      console.error('Memory search failed:', err);
      return [];
    }
  }

  /**
   * Format a single QMD result for Slack display
   */
  private formatSingleResult(result: QmdResult): string {
    const confidenceLevel =
      result.score >= 0.8 ? 'high' : result.score >= 0.6 ? 'medium' : 'low';

    const title = result.title || 'Untitled';
    const snippet = result.snippet
      ? result.snippet.replace(/@@ .+? @@[^\n]*\n?/, '').trim().slice(0, 200)
      : '';

    const parts: string[] = [];
    parts.push(`*${title}*`);
    if (snippet) {
      parts.push(snippet + (snippet.length >= 200 ? '...' : ''));
    }
    parts.push(`_Confidence: ${confidenceLevel} (${Math.round(result.score * 100)}%)_`);

    return parts.join('\n');
  }

  /**
   * Format search results as plain text
   */
  formatResponse(results: QmdResult[]): MemoryResponse {
    if (results.length === 0) {
      return {
        memories: [],
        formattedText: '',
        hasRelevantMemories: false,
      };
    }

    const formatted = results.map((r) => this.formatSingleResult(r));
    const text = [
      ':brain: *Relevant memories found:*',
      '',
      ...formatted.map((f, i) => `${i + 1}. ${f}`),
    ].join('\n');

    return {
      memories: results,
      formattedText: text,
      hasRelevantMemories: true,
    };
  }

  /**
   * Format search results as Slack blocks
   */
  formatAsBlocks(results: QmdResult[]): unknown[] {
    if (results.length === 0) {
      return [];
    }

    const blocks: unknown[] = [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: ':brain: *Relevant memories found:*',
        },
      },
      { type: 'divider' },
    ];

    for (const result of results) {
      const formatted = this.formatSingleResult(result);
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: formatted,
        },
      });
      blocks.push({ type: 'divider' });
    }

    return blocks;
  }

  /**
   * Format search results for daemon investigation context (system prompt injection).
   * Reads the full memory file for each result so the LLM has complete context
   * including frontmatter (slack_link, people_involved) and the full summary.
   */
  formatContextForInvestigation(results: QmdResult[]): string {
    if (results.length === 0) return '';

    return results
      .map((r, i) => {
        const title = r.title || 'Untitled';
        const fileContent = readMemoryFile(r.path);

        if (fileContent) {
          return `--- Memory Result ${i + 1}: **${title}** (${Math.round(r.score * 100)}% relevant) ---\n${fileContent}\n--- End Memory Result ${i + 1} ---`;
        }

        // Fallback to snippet if file can't be read
        const snippet = r.snippet
          ? r.snippet.replace(/@@ .+? @@[^\n]*\n?/, '').trim().slice(0, 300)
          : '';
        return `${i + 1}. **${title}** (${Math.round(r.score * 100)}% relevant)\n   ${snippet}${snippet.length >= 300 ? '...' : ''}`;
      })
      .join('\n\n');
  }

  /**
   * Search and respond with memory context in a Slack thread
   */
  async respond(options: {
    query: string;
    channel: string;
    threadTs?: string;
  }): Promise<MemoryResponse> {
    // Check if QMD is available
    const available = await isQmdAvailable();
    if (!available) {
      console.warn('QMD not available, skipping memory search');
      return {
        memories: [],
        formattedText: '',
        hasRelevantMemories: false,
      };
    }

    // Search for relevant memories
    const results = await this.search(options.query);
    const response = this.formatResponse(results);

    // Post to Slack if we have results and a client
    if (response.hasRelevantMemories && this.slack) {
      try {
        await this.slack.chat.postMessage({
          channel: options.channel,
          thread_ts: options.threadTs,
          text: response.formattedText,
          blocks: this.formatAsBlocks(results),
        });
      } catch (err) {
        console.error('Failed to post memory response to Slack:', err);
      }
    }

    return response;
  }
}

/**
 * Create a responder with default options
 */
export function createResponder(options?: ResponderOptions): MemoryResponder {
  return new MemoryResponder(options);
}
