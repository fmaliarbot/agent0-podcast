/**
 * Command Parser
 *
 * Extracts intent and context from natural language Slack messages.
 */

import {
  CommandIntent,
  AppContext,
  InvestigationContext,
  BotnetCommandType,
} from '../nats/types';

export interface ParsedCommand {
  intent: CommandIntent;
  rawText: string;
  confidence: number; // 0-1
}

export class CommandParser {
  // Keywords that indicate investigation intent
  private investigateKeywords = [
    'investigate',
    'look into',
    'check',
    'debug',
    'why is',
    'what happened',
    'find out',
    'figure out',
    'help with',
    'issue with',
    'problem with',
    'error in',
    'failing',
    'broken',
    'not working',
  ];

  // Keywords that map to specific apps
  private appKeywords: Record<string, AppContext> = {
    'live-api': 'live-api',
    'live api': 'live-api',
    'liveapi': 'live-api',
    'api': 'live-api',
    'backend': 'live-api',
    'elixir': 'live-api',

    'live-web': 'live-web',
    'live web': 'live-web',
    'liveweb': 'live-web',
    'web': 'live-web',
    'frontend': 'live-web',
    'website': 'live-web',

    'live-os': 'live-os',
    'live os': 'live-os',
    'liveos': 'live-os',
    'os': 'live-os',

    'back-office': 'back-office',
    'back office': 'back-office',
    'backoffice': 'back-office',
    'bo': 'back-office',
    'retool': 'back-office',
    'admin': 'back-office',

    'pwcc': 'pwcc',
    'collect': 'pwcc',
    'marketplace': 'pwcc',
    'monolith': 'pwcc',
    'php': 'pwcc',
    'laravel': 'pwcc',

    'product-sync-service': 'product-sync-service',
    'product-sync': 'product-sync-service',
    'product sync': 'product-sync-service',
    'productsync': 'product-sync-service',
    'shopify sync': 'product-sync-service',
    'shopify': 'product-sync-service',

    'collect-web': 'collect-web',
    'collect web': 'collect-web',
    'collectweb': 'collect-web',
    'collect-web-server': 'collect-web',

    'unified-seller-tools': 'unified-seller-tools',
    'unified seller tools': 'unified-seller-tools',
    'ust': 'unified-seller-tools',
    'seller-tools': 'unified-seller-tools',

    'umbrella': 'umbrella',
    'monorepo': 'umbrella',
    'deploy': 'umbrella',
    'deployment': 'umbrella',

    'fanatics-live-ios': 'fanatics-live-ios',
    'live-ios': 'fanatics-live-ios',
    'live ios': 'fanatics-live-ios',
    'ios': 'fanatics-live-ios',
    'swift': 'fanatics-live-ios',
    'iphone': 'fanatics-live-ios',
    'ipad': 'fanatics-live-ios',

    'fanatics-live-android': 'fanatics-live-android',
    'live-android': 'fanatics-live-android',
    'live android': 'fanatics-live-android',
    'android': 'fanatics-live-android',
    'kotlin': 'fanatics-live-android',

    'sensu': 'sensu',
    'component library': 'sensu',
    'design system': 'sensu',
    'storybook': 'sensu',

    'fanatics-botnet': 'fanatics-botnet',
    'botnet repo': 'fanatics-botnet',
    'botnet code': 'fanatics-botnet',

    'data-dbt-airflow': 'data-dbt-airflow',
    'dbt airflow': 'data-dbt-airflow',
    'dbt': 'data-dbt-airflow',
    'airflow': 'data-dbt-airflow',
    'data pipeline': 'data-dbt-airflow',

    'agentskills': 'agentskills',
    'agent skills': 'agentskills',
    'skills repo': 'agentskills',
  };

  // Botnet command keywords
  private botnetKeywords: Record<string, BotnetCommandType> = {
    'botnet status': 'get-status',
    'botnet ping': 'ping',
    'botnet health': 'health-check',
    'botnet metrics': 'get-metrics',
    'botnet start autonomous': 'start-autonomous',
    'botnet stop autonomous': 'stop-autonomous',
    'botnet autonomous status': 'get-autonomous-status',
    'botnet restart': 'restart-sessions',
    'botnet screenshot': 'take-screenshot',
  };

  // Patterns for extracting context
  private contextPatterns = {
    streamId: [
      /stream\s+([a-f0-9-]{36})/i,
      /show\s+([a-f0-9-]{36})/i,
      /stream[:\s]+([a-f0-9-]{36})/i,
    ],
    orderId: [
      /order\s+([a-f0-9-]{36})/i,
      /order[:\s]+([a-f0-9-]{36})/i,
      /order\s+#?(\w+)/i,
    ],
    userId: [
      /user\s+([a-f0-9-]{36})/i,
      /user[:\s]+([a-f0-9-]{36})/i,
      /user id[:\s]+([a-f0-9-]+)/i,
    ],
    userEmail: [
      /(?:user\s+)?([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i,
      /email[:\s]+([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i,
    ],
    timeRange: [
      /(?:last|past)\s+(\d+)\s*(min(?:ute)?s?|hour?s?|h|m)/i,
      /(\d+)\s*(min(?:ute)?s?|hour?s?|h|m)\s+ago/i,
      /since\s+(\d{1,2}:\d{2})/i,
    ],
  };

  parse(text: string): ParsedCommand {
    // Remove bot mention if present
    const cleanText = text.replace(/<@[A-Z0-9]+>/g, '').trim();
    const lowerText = cleanText.toLowerCase();

    // Check for set-figma-token admin command
    const figmaTokenMatch = cleanText.match(/^set-figma-token\s+(\S+)$/i);
    if (figmaTokenMatch) {
      return {
        intent: { type: 'admin_set_figma_token', payload: figmaTokenMatch[1] },
        rawText: cleanText,
        confidence: 1.0,
      };
    }

    // Check for help command
    if (lowerText === 'help' || lowerText.includes('how do i')) {
      return {
        intent: { type: 'help' },
        rawText: cleanText,
        confidence: 1.0,
      };
    }

    // Check for list/show skills command
    if (/^(?:list|show)\s+skills?$/.test(lowerText)) {
      return {
        intent: { type: 'list_skills' },
        rawText: cleanText,
        confidence: 1.0,
      };
    }

    // Check for validate skills command (optionally with a specific skill name)
    const skillsMatch = lowerText.match(/^(?:validate|check)\s+skills?\s*(.*)$/);
    if (skillsMatch) {
      const skillName = skillsMatch[1].trim() || undefined;
      return {
        intent: { type: 'validate_skills', skillName },
        rawText: cleanText,
        confidence: 1.0,
      };
    }

    // Check for test skills command (integration test via Claude CLI)
    const testSkillsMatch = lowerText.match(/^test\s+skills?\s*(.*)$/);
    if (testSkillsMatch) {
      const skillName = testSkillsMatch[1].trim() || undefined;
      return {
        intent: { type: 'test_skills', skillName },
        rawText: cleanText,
        confidence: 1.0,
      };
    }

    // Check for status command
    if (lowerText === 'status' || lowerText.includes('what is the status')) {
      return {
        intent: { type: 'status' },
        rawText: cleanText,
        confidence: 1.0,
      };
    }

    // Ollama benchmark – only when message is just the phrase plus optional [runs] [model] (no extra text)
    // Triggers: "ollama benchmark", "benchmark local models", "benchmark local models 20", "benchmark local models 20 llama3.2:1b", etc.
    const benchmarkPhrase = /^(?:ollama\s+benchmark|benchmark\s+local\s+models)\s*/i;
    if (benchmarkPhrase.test(cleanText)) {
      const remainder = cleanText.replace(benchmarkPhrase, '').trim();
      const parts = remainder.split(/\s+/).filter(Boolean);
      // Only trigger if remainder is at most runs + model (0, 1, or 2 tokens) – not "benchmark local models please run"
      if (parts.length > 2) {
        // Fall through to other intents
      } else {
        let runs = 10;
        let model: string | undefined;
        if (parts[0] && /^\d+$/.test(parts[0])) {
          runs = Math.min(50, Math.max(3, parseInt(parts[0], 10) || 10));
          model = parts[1];
        } else if (parts[0]) {
          model = parts[0];
        }
        return {
          intent: { type: 'ollama_benchmark', runs, model },
          rawText: cleanText,
          confidence: 1.0,
        };
      }
    }

    // Check for botnet commands
    for (const [keyword, commandType] of Object.entries(this.botnetKeywords)) {
      if (lowerText.includes(keyword)) {
        return {
          intent: {
            type: 'botnet',
            command: commandType,
            params: this.extractBotnetParams(cleanText, commandType),
          },
          rawText: cleanText,
          confidence: 0.9,
        };
      }
    }

    // Check for investigation intent
    const hasInvestigateKeyword = this.investigateKeywords.some((kw) =>
      lowerText.includes(kw)
    );

    if (hasInvestigateKeyword || this.looksLikeIssue(lowerText)) {
      const app = this.detectApp(lowerText);
      const context = this.extractContext(cleanText);
      const prompt = this.cleanPrompt(cleanText);

      return {
        intent: {
          type: 'investigate',
          app: app || 'all',
          prompt,
          context: Object.keys(context).length > 0 ? context : undefined,
        },
        rawText: cleanText,
        confidence: hasInvestigateKeyword ? 0.9 : 0.6,
      };
    }

    // Unknown intent
    return {
      intent: { type: 'unknown', rawText: cleanText },
      rawText: cleanText,
      confidence: 0,
    };
  }

  private detectApp(text: string): AppContext | null {
    for (const [keyword, app] of Object.entries(this.appKeywords)) {
      if (text.includes(keyword)) {
        return app;
      }
    }
    return null;
  }

  private extractContext(text: string): InvestigationContext {
    const context: InvestigationContext = {};

    // Extract stream/show ID
    for (const pattern of this.contextPatterns.streamId) {
      const match = text.match(pattern);
      if (match) {
        context.streamId = match[1];
        break;
      }
    }

    // Extract order ID
    for (const pattern of this.contextPatterns.orderId) {
      const match = text.match(pattern);
      if (match) {
        context.orderId = match[1];
        break;
      }
    }

    // Extract user ID
    for (const pattern of this.contextPatterns.userId) {
      const match = text.match(pattern);
      if (match) {
        context.userId = match[1];
        break;
      }
    }

    // Extract email
    for (const pattern of this.contextPatterns.userEmail) {
      const match = text.match(pattern);
      if (match) {
        context.userEmail = match[1];
        break;
      }
    }

    // Extract time range
    for (const pattern of this.contextPatterns.timeRange) {
      const match = text.match(pattern);
      if (match) {
        context.timeRange = match[0];
        break;
      }
    }

    // Look for error messages (text in quotes or after "error:")
    const errorMatch =
      text.match(/error[:\s]+["']?([^"'\n]+)["']?/i) ||
      text.match(/"([^"]+error[^"]+)"/i);
    if (errorMatch) {
      context.errorMessage = errorMatch[1].trim();
    }

    return context;
  }

  private cleanPrompt(text: string): string {
    // Remove common prefixes
    const prompt = text
      .replace(/^(investigate|look into|check|debug|help with)\s*/i, '')
      .replace(/^(the|an?)\s+/i, '');

    // Keep it as the main investigation prompt
    return prompt.trim();
  }

  private looksLikeIssue(text: string): boolean {
    // Check for issue-related language
    const issueIndicators = [
      'error',
      'fail',
      'crash',
      'slow',
      'timeout',
      'stuck',
      'not loading',
      'broken',
      'bug',
      'wrong',
      'incorrect',
      'missing',
      "can't",
      "won't",
      "doesn't",
    ];

    return issueIndicators.some((indicator) => text.includes(indicator));
  }

  private extractBotnetParams(text: string, command: BotnetCommandType): Record<string, any> {
    const params: Record<string, any> = {};

    if (command === 'start-autonomous') {
      // Extract show IDs
      const uuids = text.match(/[a-f0-9-]{36}/gi);
      if (uuids) {
        params.showIds = uuids;
      }

      // Extract session count
      const sessionMatch = text.match(/(\d+)\s*sessions?/i);
      if (sessionMatch) {
        params.sessionsPerHost = parseInt(sessionMatch[1]);
      }
    }

    return params;
  }
}
