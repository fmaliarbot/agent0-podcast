/**
 * Context Gatherer
 *
 * Prompts users for missing context before starting an investigation.
 * Uses Slack Block Kit for interactive UI.
 */

import { AppContext, InvestigationContext, ContextGatheringState } from '../nats/types';
import { ParsedCommand } from './command-parser';

interface ContextField {
  key: keyof InvestigationContext;
  label: string;
  placeholder: string;
  priority: number; // Lower = more important
  optional: boolean;
}

export class ContextGatherer {
  private states: Map<string, ContextGatheringState> = new Map();

  // Fields that can be gathered, in order of importance
  private contextFields: ContextField[] = [
    {
      key: 'streamId',
      label: 'Stream/Show ID',
      placeholder: 'e.g., abc123-def456-...',
      priority: 1,
      optional: true,
    },
    {
      key: 'userEmail',
      label: 'User Email',
      placeholder: 'e.g., user@example.com',
      priority: 2,
      optional: true,
    },
    {
      key: 'orderId',
      label: 'Order ID',
      placeholder: 'e.g., abc123-def456-...',
      priority: 3,
      optional: true,
    },
    {
      key: 'errorMessage',
      label: 'Error Message',
      placeholder: 'Copy the error message here',
      priority: 4,
      optional: true,
    },
    {
      key: 'timeRange',
      label: 'When did this happen?',
      placeholder: 'e.g., last 30 minutes',
      priority: 5,
      optional: true,
    },
  ];

  /**
   * Check what context is missing for a parsed command
   */
  getMissingContext(parsed: ParsedCommand): string[] {
    if (parsed.intent.type !== 'investigate') return [];

    const missing: string[] = [];

    // App is required if not specified
    if (!parsed.intent.app || parsed.intent.app === 'all') {
      // We can proceed with 'all', but it's better to know the specific app
      // Only ask if the confidence is low
      if (parsed.confidence < 0.7) {
        missing.push('app');
      }
    }

    // Check if we have at least one piece of context
    const context = parsed.intent.context || {};
    const hasAnyContext =
      context.streamId ||
      context.orderId ||
      context.userId ||
      context.userEmail ||
      context.timeRange;

    // If no context at all, suggest providing some
    if (!hasAnyContext && parsed.confidence < 0.8) {
      missing.push('anyContext');
    }

    return missing;
  }

  /**
   * Build Slack blocks for gathering missing context
   */
  buildContextBlocks(parsed: ParsedCommand, missing: string[]): any[] {
    const blocks: any[] = [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: ':mag: I can help investigate this. A bit more info would help me find the root cause faster:',
        },
      },
    ];

    // App selection if needed
    if (missing.includes('app')) {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: '*Which application is affected?*',
        },
      });
      blocks.push({
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Live API' },
            value: 'live-api',
            action_id: 'context_app_live-api',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Live Web' },
            value: 'live-web',
            action_id: 'context_app_live-web',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Back Office' },
            value: 'back-office',
            action_id: 'context_app_back-office',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Product Sync' },
            value: 'product-sync-service',
            action_id: 'context_app_product-sync-service',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Collect Web' },
            value: 'collect-web',
            action_id: 'context_app_collect-web',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Unified Seller Tools' },
            value: 'unified-seller-tools',
            action_id: 'context_app_unified-seller-tools',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Data dbt Airflow' },
            value: 'data-dbt-airflow',
            action_id: 'context_app_data-dbt-airflow',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'PWCC/Collect' },
            value: 'pwcc',
            action_id: 'context_app_pwcc',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'iOS App' },
            value: 'fanatics-live-ios',
            action_id: 'context_app_fanatics-live-ios',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Android App' },
            value: 'fanatics-live-android',
            action_id: 'context_app_fanatics-live-android',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Sensu (DS)' },
            value: 'sensu',
            action_id: 'context_app_sensu',
          },
        ],
      });
      blocks.push({
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Not sure / All' },
            value: 'all',
            action_id: 'context_app_all',
            style: 'primary',
          },
        ],
      });
    }

    // Context suggestions if needed
    if (missing.includes('anyContext')) {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: '*Any of these would help (optional):*',
        },
      });

      blocks.push({
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: '• Stream/Show ID\n• User email\n• Order ID\n• Error message\n• Time when it happened',
          },
        ],
      });

      blocks.push({
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: "I don't have any extra info" },
            value: 'none',
            action_id: 'context_skip',
            style: 'primary',
          },
        ],
      });
    }

    // Store state for this thread
    const threadTs = Date.now().toString(); // Will be replaced with actual thread_ts
    this.states.set(threadTs, {
      investigationId: '',
      slackThreadTs: threadTs,
      app: parsed.intent.type === 'investigate' ? parsed.intent.app : undefined,
      prompt: parsed.intent.type === 'investigate' ? parsed.intent.prompt : parsed.rawText,
      context: parsed.intent.type === 'investigate' ? parsed.intent.context || {} : {},
      pendingQuestions: [],
      isComplete: false,
    });

    return blocks;
  }

  /**
   * Build blocks showing current progress
   */
  buildProgressBlocks(state: ContextGatheringState): any[] {
    const blocks: any[] = [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: ':mag: Setting up investigation...',
        },
      },
    ];

    // Show what we have so far
    const collected: string[] = [];
    if (state.app) collected.push(`*App:* ${state.app}`);
    if (state.context?.streamId) collected.push(`*Stream:* ${state.context.streamId}`);
    if (state.context?.userEmail) collected.push(`*User:* ${state.context.userEmail}`);
    if (state.context?.orderId) collected.push(`*Order:* ${state.context.orderId}`);

    if (collected.length > 0) {
      blocks.push({
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: collected.join('\n'),
          },
        ],
      });
    }

    return blocks;
  }

  /**
   * Add a response to the gathering state
   */
  addResponse(threadTs: string, field: string, value: string): void {
    const state = this.states.get(threadTs);
    if (!state) return;

    if (field.startsWith('app_')) {
      state.app = value as AppContext;
    } else if (field === 'skip') {
      // User skipped providing extra context
      state.isComplete = true;
    } else {
      // Add to context
      (state.context as any)[field] = value;
    }

    // Check if complete (at minimum we need the prompt)
    if (state.app && state.prompt) {
      state.isComplete = true;
    }
  }

  /**
   * Get the current state for a thread
   */
  getState(threadTs: string): ContextGatheringState | undefined {
    return this.states.get(threadTs);
  }

  /**
   * Check if gathering is complete
   */
  isComplete(state: ContextGatheringState): boolean {
    return state.isComplete || (!!state.app && !!state.prompt);
  }

  /**
   * Clear state for a thread
   */
  clearState(threadTs: string): void {
    this.states.delete(threadTs);
  }

  /**
   * Create the initial state for a new gathering session
   */
  createState(threadTs: string, prompt: string, app?: AppContext): ContextGatheringState {
    const state: ContextGatheringState = {
      investigationId: '',
      slackThreadTs: threadTs,
      app,
      prompt,
      context: {},
      pendingQuestions: [],
      isComplete: false,
    };
    this.states.set(threadTs, state);
    return state;
  }
}
