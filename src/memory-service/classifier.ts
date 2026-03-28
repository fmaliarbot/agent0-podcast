/**
 * Memory Classifier
 *
 * Classifies "remember X" requests as one of:
 * - directive: global convention/workflow/contact → directives.md (loaded every session)
 * - user_preference: personal to the speaker → user-prefs/{slackId}.md (loaded for that user only)
 * - fact: incident detail/system behavior/historical context → QMD manual/ (searchable archive)
 *
 * Uses Ollama (same model as SecurityGuard/ClassificationService) for classification.
 */

import type { MemoryClassifyResponse, MemoryDirectiveSection } from '../nats/types';

export interface MemoryClassifierConfig {
  ollamaUrl: string;
  model: string;
  timeoutMs: number;
  enabled: boolean;
}

const DEFAULT_CONFIG: MemoryClassifierConfig = {
  ollamaUrl: process.env.OLLAMA_URL || 'http://localhost:11434',
  model: process.env.OLLAMA_GUARD_MODEL || 'llama3.2:3b',
  timeoutMs: 15_000,
  enabled: process.env.GUARD_ENABLED !== 'false',
};

const CLASSIFICATION_PROMPT = `You classify "remember X" requests for a multi-user engineering assistant.

DIRECTIVE = global knowledge that the whole team benefits from: who owns what, team conventions,
workflow rules, standing instructions. Loaded into EVERY future session for ALL users.
Examples:
- "remember that team-marketplace uses Go, not Elixir"
- "remember to always check Datadog before querying the database"
- "remember that @sarah owns the Shopify sync"
- "remember that we prefer tabs over spaces in live-api"
- "remember that I'm the lead for Instant Rips" (ownership — everyone should know)
- "remember my role is backend engineer on the marketplace team" (team structure)
- "remember that Michael owns the checkout flow" (people & contacts)

USER_PREFERENCE = personal style/behavior preferences for how the assistant should respond to THIS user.
Loaded only into THAT user's sessions — not visible to other users.
Examples:
- "remember I prefer verbose investigation output"
- "remember that I like to see SQL queries in my investigations"
- "remember for me to always show raw Datadog queries"
- "remember I prefer concise answers"
- "remember to always include line numbers when showing me code"

FACT = incident detail, system behavior, historical event, or technical finding.
Stored in a searchable archive and retrieved on-demand.
Examples:
- "remember that the Redis connection leak on March 5 was caused by missing pool.release()"
- "remember that live-api v2.48 added rate limiting to the bids endpoint"
- "remember that the checkout failure was due to a Stripe webhook timeout"
- "remember that we saw 502s during the Feb 14 auction due to ALB misconfiguration"

Key signals for USER_PREFERENCE vs DIRECTIVE:
- Ownership/role claims ("I'm the lead for X", "I own Y", "my role is Z") → DIRECTIVE (People & Contacts)
  These tell the team WHO owns WHAT — everyone benefits from knowing this.
- Personal style ("I prefer", "I like", "for me", "show me") → USER_PREFERENCE
  These control how the assistant responds to one person — irrelevant to others.
- First person + ownership/team-structure → directive
- First person + output/style/behavior → user_preference
- General conventions ("we use", "the standard is", "always", "never") → directive

SECTION (only for directives):
- "Architecture" — tech stack choices, repo ownership, codebase conventions
- "People & Contacts" — who owns what, who to ask about X, role assignments
- "Workflow" — investigation steps, preferred tools, process rules
- "General" — anything that doesn't fit the above

Classify this request:
"""
MEMORY_TEXT
"""

Respond with ONLY valid JSON:
{"type": "directive" or "user_preference" or "fact", "section": "Architecture" or "People & Contacts" or "Workflow" or "General", "confidence": 0.0-1.0}`;

export class MemoryClassifier {
  private config: MemoryClassifierConfig;

  constructor(config: Partial<MemoryClassifierConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  async classify(text: string): Promise<MemoryClassifyResponse> {
    if (!this.config.enabled) {
      return this.fallbackClassify(text);
    }

    try {
      const prompt = CLASSIFICATION_PROMPT.replace('MEMORY_TEXT', text.slice(0, 1000));

      const response = await fetch(`${this.config.ollamaUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          prompt,
          stream: false,
          options: { temperature: 0, num_predict: 80 },
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Ollama returned ${response.status}`);
      }

      const data = (await response.json()) as { response: string };
      const jsonMatch = data.response.match(/\{[\s\S]*\}/);

      if (jsonMatch) {
        const result = JSON.parse(jsonMatch[0]);
        const validTypes = ['directive', 'user_preference', 'fact'];
        const type = validTypes.includes(result.type) ? result.type : 'directive';
        const validSections: MemoryDirectiveSection[] = ['Architecture', 'People & Contacts', 'Workflow', 'General'];
        const section = validSections.includes(result.section) ? result.section : 'General';
        const confidence = typeof result.confidence === 'number' ? result.confidence : 0.7;

        const needsClarification = type !== 'fact' && confidence < 0.6;

        return {
          type,
          section: type === 'directive' ? section : undefined,
          confidence,
          needsClarification,
        };
      }
    } catch (err) {
      console.warn('[MemoryClassifier] LLM classification failed:', err instanceof Error ? err.message : err);
    }

    return this.fallbackClassify(text);
  }

  /**
   * Heuristic fallback when Ollama is unavailable.
   */
  fallbackClassify(text: string): MemoryClassifyResponse {
    const lower = text.toLowerCase();

    // Ownership/role patterns are DIRECTIVES (People & Contacts), not user preferences.
    // "I'm the lead for X", "I own Y", "my role is Z on team W" — team structure knowledge.
    const ownershipPatterns = [
      /i(?:'m| am) the (?:lead|owner|tech lead|technical lead|manager|point person)/,
      /i (?:own|manage|maintain|lead)\b/,
      /my role is .+ (?:on|for|in) (?:the|team)/,
      /i(?:'m| am) (?:responsible|accountable) for/,
      /i(?:'m| am) on (?:the )?\w+ team/,
    ];
    const isOwnership = ownershipPatterns.some((p) => p.test(lower));
    if (isOwnership) {
      return { type: 'directive', section: 'People & Contacts', confidence: 0.8 };
    }

    // Strong user-preference patterns — "for me" at the start, "when I ask", etc.
    const strongUserPrefPatterns = [
      /^for me\b/,
      /\bwhen i ask\b/,
      /\bmy preference is\b/,
    ];
    const isStrongUserPref = strongUserPrefPatterns.some((p) => p.test(lower));
    if (isStrongUserPref) {
      return { type: 'user_preference', confidence: 0.8 };
    }

    const userPrefSignals = [
      'i prefer', 'i like', 'for me', 'i want',
      'i usually', 'my preference', 'show me', 'give me',
      'i\'d rather', 'when i ask',
    ];

    const directiveSignals = [
      'always', 'never', 'we prefer', 'we use', 'don\'t', 'do not',
      'convention', 'rule', 'standard', 'default', 'the team',
      'owns', 'responsible', 'go-to', 'contact',
      'check first', 'before', 'instead of', 'rather than',
    ];

    const factSignals = [
      'was caused by', 'root cause', 'happened', 'incident',
      'outage', 'deployed', 'released', 'merged', 'fixed',
      'discovered', 'found that', 'turned out', 'version',
    ];

    const userPrefScore = userPrefSignals.filter((s) => lower.includes(s)).length;
    const directiveScore = directiveSignals.filter((s) => lower.includes(s)).length;
    const factScore = factSignals.filter((s) => lower.includes(s)).length;

    if (factScore > directiveScore && factScore > userPrefScore) {
      return { type: 'fact', confidence: 0.5 };
    }

    if (userPrefScore > directiveScore) {
      return { type: 'user_preference', confidence: userPrefScore >= 2 ? 0.7 : 0.5 };
    }

    let section: MemoryDirectiveSection = 'General';
    if (lower.includes('owns') || lower.includes('contact') || lower.includes('ask') || lower.includes('@')) {
      section = 'People & Contacts';
    } else if (lower.includes('uses') || lower.includes('repo') || lower.includes('stack') || lower.includes('not elixir') || lower.includes('not go')) {
      section = 'Architecture';
    } else if (lower.includes('check') || lower.includes('always') || lower.includes('before') || lower.includes('workflow')) {
      section = 'Workflow';
    }

    const needsClarification = directiveScore > 0 && userPrefScore > 0 && Math.abs(directiveScore - userPrefScore) <= 1;

    return { type: 'directive', section, confidence: 0.4, needsClarification };
  }
}
