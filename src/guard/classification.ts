/**
 * Classification Service
 *
 * Handles Slack-specific UX classification.
 * Determines user intent and response types for better UX decisions.
 * Uses a pluggable LLM backend (Haiku or Ollama).
 */

import { type GuardLLMBackend, createGuardBackend } from './llm-backend';

export interface ClassificationConfig {
  timeoutMs: number;
  enabled: boolean;
}

export interface QueryClassification {
  supported: boolean;
  type?: 'code' | 'code_change' | 'logs' | 'database' | 'investigation' | 'git' | 'general' | 'analytics' | 'other';
  domain?: 'live' | 'collect' | 'unclear';
  repo?: 'live-api' | 'live-web' | 'collect-web' | 'unified-seller-tools' | 'data-dbt-airflow' | 'live-os' | 'fanatics-live-ios' | 'fanatics-live-android' | 'sensu' | 'back-office' | 'pwcc' | 'infra' | 'agent0' | 'product-sync-service' | 'umbrella' | 'agentskills' | 'unclear';
  context?: {
    userId?: string;
    userEmail?: string;
    orderId?: string;
    streamId?: string;
    timeRange?: string;
    errorMessage?: string;
    prNumber?: string;
    environment?: 'prod' | 'dev';
  };
  needsClarification?: boolean;
  clarificationPrompt?: string;
  reason?: string;
}

export interface ClaudeResponseClassification {
  proposingFix: boolean;
  askingForApproval: boolean;
  summary?: string;
}

export type UserFollowupType = 'agreement' | 'approval' | 'question' | 'abort' | 'tangent';

export interface UserFollowupClassification {
  type: UserFollowupType;
  confidence: number;
}

export interface CodeChangePermissionCheck {
  isCodeChangePermissionError: boolean;
  reason?: string;
}

export interface UnsupportedRepoCheck {
  isUnsupportedRepo: boolean;
  repoName?: string;
  reason?: string;
}

export class ClassificationService {
  private config: ClassificationConfig;
  private backend: GuardLLMBackend;

  constructor(config: Partial<ClassificationConfig> = {}, backend?: GuardLLMBackend) {
    this.config = {
      timeoutMs: config.timeoutMs || 60000,
      enabled: config.enabled ?? (process.env.GUARD_ENABLED !== 'false'),
    };
    this.backend = backend || createGuardBackend();

    console.log(`[ClassificationService] Initialized with backend: ${this.backend.provider}, enabled: ${this.config.enabled}`);
  }

  /**
   * Run a classification function 3 times in parallel and return majority result.
   */
  private async majorityVote<T>(
    classifyFn: () => Promise<T>,
    getBooleanKey: (result: T) => boolean,
    mergeFn: (results: T[]) => T
  ): Promise<T> {
    const startTime = Date.now();

    const results = await Promise.all([
      classifyFn(),
      classifyFn(),
      classifyFn(),
    ]);

    const trueVotes = results.filter(r => getBooleanKey(r)).length;
    const majorityIsTrue = trueVotes >= 2;

    console.log(`[ClassificationService] Majority vote: ${trueVotes}/3 voted true, majority=${majorityIsTrue} (${Date.now() - startTime}ms)`);

    return mergeFn(results.filter(r => getBooleanKey(r) === majorityIsTrue));
  }

  /**
   * Classify if a query is supported by Agent0
   */
  async classifyQuery(input: string): Promise<QueryClassification> {
    if (!this.config.enabled) {
      return { supported: true, type: 'other' };
    }

    try {
      const result = await this.majorityVote<QueryClassification>(
        () => this.llmClassifyQuery(input),
        (r) => r.supported,
        (results) => {
          const types = results.map(r => r.type).filter(Boolean);
          const typeCount = new Map<string, number>();
          types.forEach(t => typeCount.set(t!, (typeCount.get(t!) || 0) + 1));
          const mostCommonType = [...typeCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];

          const mergedContext = results.reduce((acc, r) => ({ ...acc, ...r.context }), {});

          return {
            supported: results[0]?.supported ?? true,
            type: mostCommonType as QueryClassification['type'] || results[0]?.type,
            domain: results[0]?.domain,
            repo: results[0]?.repo,
            context: mergedContext,
            needsClarification: results.some(r => r.needsClarification),
            clarificationPrompt: results.find(r => r.clarificationPrompt)?.clarificationPrompt,
            reason: results[0]?.reason,
          };
        }
      );

      if (!result.supported) {
        console.log(`[ClassificationService] Query not supported: ${result.reason}`);
      } else {
        console.log(`[ClassificationService] Query classified as: ${result.type}`);
      }
      return result;
    } catch (error) {
      console.error(`[ClassificationService] Query classification failed, blocking for safety: ${error}`);
      return { supported: false, reason: 'Classification unavailable — request blocked for safety' };
    }
  }

  /**
   * Use LLM to classify query type and extract context
   */
  private async llmClassifyQuery(input: string): Promise<QueryClassification> {
    const prompt = `You are a query classifier for Fanatics Live/Collect engineering assistant.
This assistant has BROAD capabilities including code, databases, logs, analytics, general knowledge, and more.

PRODUCTS:
- "live": Streaming platform - auctions, breaks, livestreams, streams, shows, sellers
- "collect": Marketplace - trading cards, marketplace transactions, PWCC, listings, consignments, vault
- Note: Instant Rips (IR) is user-facing Live feature but uses Collect's database/vault

REPOSITORIES:
- "live-api": Elixir backend (serves both Live and Collect)
- "live-web": Web frontend (React)
- "live-os": Seller tool / LiveOS
- "fanatics-live-ios": iOS mobile app
- "fanatics-live-android": Android mobile app
- "sensu": React/TypeScript component library (design system, Vite, Tailwind, Storybook)
- "back-office": Admin tools (Collect only, Go/Retool)
- "pwcc": Legacy PHP marketplace monolith
- "infra": Infrastructure, Kubernetes, Helm charts, Terraform, deployment configs
- "agent0": Agent0 bot itself, Claude integrations, Slack bot, investigation daemon
- "agentskills": Agent skills repository (SKILL.md files, manifest.json, Claude Code skill definitions)
- "data-dbt-airflow": Data pipeline repo (Python, dbt, Airflow, SQL transformations, analytics engineering)

SUPPORTED query types (be VERY permissive — when in doubt, mark as supported):
- "code": Code searches, file locations, function explanations, architecture
- "code_change": Implementing features, fixing bugs, writing code, refactoring
- "logs": Log analysis, Datadog queries, error searches, metrics, traces, APM
- "database": Database queries, data lookups, SQL questions
- "investigation": Production issues, debugging, incident analysis
- "git": PR reviews, PR creation, commits, branches, GitHub operations
- "analytics": Business analytics, dashboards, Sigma reports, BI queries, KPIs
- "general": Company/team questions, engineering knowledge, process questions, tooling questions, how-to questions, anything work-related that doesn't fit other categories

CONTEXT to extract (if mentioned):
- userId: UUID of a user
- userEmail: Email address
- orderId: Order UUID
- streamId: Stream/show UUID
- timeRange: Time period like "last 2 hours", "past week"
- errorMessage: Quoted error text
- prNumber: PR number like "#1234" or "1234"
- environment: "prod" (default) or "dev" (only if user explicitly says "dev", "development", "staging", or "test environment")

CRITICAL RULES:
- Default to supported=true. Only set supported=false for PURE entertainment/personal requests with ZERO work relevance.
- Questions about people, teams, roles, org structure → supported=true, type="general"
- Questions about tools, processes, how things work → supported=true, type="general"
- Questions about business metrics, revenue, GMV, sellers → supported=true, type="analytics" or "database"
- Vague or unclear questions → supported=true (let the AI figure it out)
- Only set needsClarification=true if the query is TRULY ambiguous about which repo to target.
- Keywords like "FanCash", "breaks", "auctions", "streams", "sellers", "LiveOS" indicate Live product.
- Keywords like "vault", "marketplace", "consignment", "PWCC", "listings" indicate Collect product.
- ALWAYS set environment to "prod" unless user explicitly mentions dev/development/staging.
- When in doubt, set supported=true, domain="unclear", repo="unclear" and proceed WITHOUT clarification.

UNSUPPORTED (supported=false) — ONLY these narrow categories:
- Pure jokes/riddles with no work context ("tell me a joke", "what's 2+2")
- Purely personal requests ("write me a poem", "plan my vacation", "what should I eat for dinner")
- Completely unrelated topics ("who won the Super Bowl", "what's the weather")

Examples:
Query: "what IR transfer failures happened in the past 3 weeks"
{"supported":true,"type":"logs","domain":"live","repo":"live-api","context":{"timeRange":"past 3 weeks","environment":"prod"}}

Query: "why is user abc@test.com getting errors on checkout"
{"supported":true,"type":"investigation","domain":"live","repo":"live-api","context":{"userEmail":"abc@test.com","environment":"prod"}}

Query: "who is the CTO?"
{"supported":true,"type":"general","domain":"unclear","repo":"unclear","context":{"environment":"prod"}}

Query: "how does our deployment process work?"
{"supported":true,"type":"general","domain":"unclear","repo":"infra","context":{"environment":"prod"}}

Query: "what's the GMV for last month?"
{"supported":true,"type":"analytics","domain":"unclear","repo":"live-api","context":{"timeRange":"last month","environment":"prod"}}

Query: "where is the authentication logic"
{"supported":true,"type":"code","domain":"unclear","repo":"unclear","context":{"environment":"prod"},"needsClarification":true,"clarificationPrompt":"Which repo? (live-api, live-web, collect-web, unified-seller-tools, data-dbt-airflow, live-os, back-office, product-sync-service, umbrella, fanatics-live-ios, fanatics-live-android, sensu, agentskills)"}

Query: "fix the seller dashboard loading bug in LiveOS"
{"supported":true,"type":"code_change","domain":"live","repo":"live-os","context":{"environment":"prod"}}

Query: "review PR #1234 on live-web"
{"supported":true,"type":"git","domain":"unclear","repo":"live-web","context":{"prNumber":"1234","environment":"prod"}}

Query: "what Sigma dashboards do we have?"
{"supported":true,"type":"analytics","domain":"unclear","repo":"unclear","context":{"environment":"prod"}}

Query: "how do I connect to the prod database?"
{"supported":true,"type":"general","domain":"unclear","repo":"unclear","context":{"environment":"prod"}}

Query: "what teams use agent0?"
{"supported":true,"type":"general","domain":"unclear","repo":"agent0","context":{"environment":"prod"}}

Query: "tell me a joke"
{"supported":false,"reason":"pure entertainment - not work related"}

Query: "what should I have for lunch?"
{"supported":false,"reason":"personal request - not work related"}

Query: "check logs for order 550e8400-e29b-41d4-a716-446655440000"
{"supported":true,"type":"logs","domain":"unclear","repo":"live-api","context":{"orderId":"550e8400-e29b-41d4-a716-446655440000","environment":"prod"}}

Query: "hey"
{"supported":true,"type":"general","domain":"unclear","repo":"unclear","context":{"environment":"prod"}}

Now classify:
"""
${input.substring(0, 2000)}
"""

Respond with ONLY valid JSON:`;

    const response = await this.backend.generate(prompt, {
      maxTokens: 1024,
      timeoutMs: this.config.timeoutMs,
    });

    try {
      const cleaned = response.replace(/```json\s*/g, '').replace(/```\s*/g, '');
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const result = JSON.parse(jsonMatch[0]);
        const context = result.context || {};
        if (!context.environment) {
          context.environment = 'prod';
        }
        return {
          supported: result.supported === true,
          type: result.type,
          domain: result.domain,
          repo: result.repo,
          context,
          needsClarification: result.needsClarification,
          clarificationPrompt: result.clarificationPrompt,
          reason: result.reason,
        };
      }
      console.warn(`[ClassificationService] Query classification: no JSON object found in response (${response.length} chars): ${response.substring(0, 300)}`);
    } catch (parseError) {
      const truncated = !response.includes('}') || response.endsWith('...');
      console.warn(`[ClassificationService] Query classification parse failed (${response.length} chars, truncated=${truncated}): ${parseError instanceof Error ? parseError.message : parseError} | response: ${response.substring(0, 300)}`);
    }

    return { supported: false, reason: 'Classification response unparseable — blocked for safety' };
  }

  /**
   * Classify Claude's response to detect if it's proposing a fix
   */
  async classifyClaudeResponse(response: string): Promise<ClaudeResponseClassification> {
    if (!this.config.enabled) {
      return { proposingFix: false, askingForApproval: false };
    }

    try {
      const result = await this.majorityVote<ClaudeResponseClassification>(
        () => this.llmClassifyClaudeResponse(response),
        (r) => r.proposingFix,
        (results) => {
          const withSummary = results.find(r => r.summary);
          return {
            proposingFix: results[0]?.proposingFix ?? false,
            askingForApproval: results.some(r => r.askingForApproval),
            summary: withSummary?.summary || results[0]?.summary,
          };
        }
      );

      if (result.proposingFix) {
        console.log(`[ClassificationService] Claude response classified as proposing fix: ${result.summary?.substring(0, 50)}...`);
      } else {
        console.log(`[ClassificationService] Claude response classified as NOT proposing fix`);
      }
      return result;
    } catch (error) {
      console.warn(`[ClassificationService] Claude response classification failed: ${error}`);
      return { proposingFix: false, askingForApproval: false };
    }
  }

  private async llmClassifyClaudeResponse(response: string): Promise<ClaudeResponseClassification> {
    const prompt = `Analyze this AI assistant response about a software issue.

Does it:
1. Propose a specific code fix or implementation approach? (proposingFix)
2. Ask the user for approval to proceed with changes? (askingForApproval)

Examples of proposingFix=true:
- "I found the bug. The fix would be to add idempotency checking in the webhook handler..."
- "Here's what needs to change: modify the handlePayment function to check for existing payments..."
- "I recommend implementing a mutex lock in the transfer process..."

Examples of proposingFix=false:
- "The error is caused by a timeout in the database connection..."
- "Let me check the logs for more information..."
- "I found that the user's account has been suspended..."

Response to analyze (last 3000 chars - fix proposals typically at end):
"""
${response.length > 3000 ? response.substring(response.length - 3000) : response}
"""

Respond with ONLY JSON: {"proposingFix": bool, "askingForApproval": bool, "summary": "brief description of proposed fix if proposingFix=true"}`;

    const llmResponse = await this.backend.generate(prompt, {
      maxTokens: 1024,
      timeoutMs: this.config.timeoutMs,
    });

    try {
      const cleaned = llmResponse.replace(/```json\s*/g, '').replace(/```\s*/g, '');
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const result = JSON.parse(jsonMatch[0]);
        return {
          proposingFix: result.proposingFix === true,
          askingForApproval: result.askingForApproval === true,
          summary: result.summary,
        };
      }
    } catch (parseError) {
      console.warn(`[ClassificationService] Failed to parse Claude response classification: ${llmResponse.substring(0, 200)}`);
    }

    return { proposingFix: false, askingForApproval: false };
  }

  /**
   * Classify user's follow-up message in context of current planning state
   */
  async classifyUserFollowup(
    userMessage: string,
    currentState: 'investigating' | 'planning_discussion' | 'ready_to_implement'
  ): Promise<UserFollowupClassification> {
    if (!this.config.enabled) {
      return { type: 'question', confidence: 0.5 };
    }

    try {
      const result = await this.llmClassifyUserFollowup(userMessage, currentState);
      console.log(`[ClassificationService] User followup classified as: ${result.type} (confidence: ${result.confidence})`);
      return result;
    } catch (error) {
      console.warn(`[ClassificationService] User followup classification failed: ${error}`);
      return { type: 'question', confidence: 0.5 };
    }
  }

  private async llmClassifyUserFollowup(
    userMessage: string,
    currentState: string
  ): Promise<UserFollowupClassification> {
    const prompt = `The conversation is currently in "${currentState}" state.
An AI assistant has been helping investigate a software issue${currentState === 'planning_discussion' ? ' and proposed a code fix' : ''}.

Classify the user's message:
- "agreement": User agrees with proposed approach ("sounds good", "yes", "that makes sense", "ok")
- "approval": User explicitly approves implementation ("go ahead", "do it", "create the ticket", "implement it", "yes, go ahead and implement")
- "question": User asking clarifying question about the fix or issue
- "abort": User wants to cancel, reject, close, or invalidate the plan ("never mind", "abort", "don't do it", "cancel", "stop", "close the PR", "mark as invalid", "reject", "don't implement")
- "tangent": User asking about something unrelated to the current discussion

Note: "agreement" means they agree with the analysis/approach but aren't explicitly asking to implement.
"approval" means they want to proceed with actual implementation (create ticket, write code, etc.)
IMPORTANT: If user wants to CLOSE, REJECT, INVALIDATE, or CANCEL anything (ticket, PR, plan), classify as "abort" NOT "approval".

Examples:
- "yes, propose a fix" → agreement (agreeing to discuss fix, not to implement)
- "sounds good" → agreement
- "looks good, implement it" → approval
- "go ahead and create the ticket" → approval
- "what about the other endpoint?" → question
- "never mind" → abort
- "close the PR" → abort (rejecting the plan)
- "mark the ticket as invalid" → abort (rejecting the plan)
- "reject this plan" → abort
- "don't implement this" → abort
- "how does the auth system work?" → tangent

User message:
"""
${userMessage.substring(0, 500)}
"""

Respond with ONLY JSON: {"type": "agreement|approval|question|abort|tangent", "confidence": 0.0-1.0}`;

    const response = await this.backend.generate(prompt, {
      maxTokens: 1024,
      timeoutMs: this.config.timeoutMs,
    });

    try {
      const cleaned = response.replace(/```json\s*/g, '').replace(/```\s*/g, '');
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const result = JSON.parse(jsonMatch[0]);
        const validTypes = ['agreement', 'approval', 'question', 'abort', 'tangent'];
        return {
          type: validTypes.includes(result.type) ? result.type : 'question',
          confidence: typeof result.confidence === 'number' ? result.confidence : 0.5,
        };
      }
    } catch (parseError) {
      console.warn(`[ClassificationService] Failed to parse user followup classification: ${response.substring(0, 200)}`);
    }

    return { type: 'question', confidence: 0.5 };
  }

  /**
   * Detect if Claude's output contains a permission error related to code changes
   */
  async detectCodeChangePermissionFailure(output: string): Promise<CodeChangePermissionCheck> {
    if (!this.config.enabled) {
      return { isCodeChangePermissionError: false };
    }

    const permissionKeywords = /permission|denied|cannot (write|edit|modify)|read-only|not available/i;
    if (!permissionKeywords.test(output)) {
      return { isCodeChangePermissionError: false };
    }

    try {
      const result = await this.llmDetectCodeChangePermissionFailure(output);
      if (result.isCodeChangePermissionError) {
        console.log(`[ClassificationService] Detected code-change permission error: ${result.reason}`);
      }
      return result;
    } catch (error) {
      console.warn(`[ClassificationService] Permission failure detection failed: ${error}`);
      return { isCodeChangePermissionError: false };
    }
  }

  private async llmDetectCodeChangePermissionFailure(output: string): Promise<CodeChangePermissionCheck> {
    const prompt = `Analyze this AI assistant response for permission errors.

Is this response indicating a PERMISSION ERROR specifically related to CODE CHANGES (editing/writing files)?

Examples of code-change permission errors (isCodeChangePermissionError=true):
- "I don't have permission to edit this file"
- "I cannot write to the back-office-go directory"
- "The Edit tool is not available"
- "Permission denied when trying to modify..."
- "I'm unable to make changes to the codebase"

Examples that are NOT code-change permission errors (isCodeChangePermissionError=false):
- "Cannot connect to the database"
- "MCP server not available"
- "API rate limit exceeded"
- "Permission denied accessing Datadog"
- General investigation findings without permission issues
- Successful responses

Response to analyze:
"""
${output.substring(0, 2000)}
"""

Respond with ONLY JSON: {"isCodeChangePermissionError": bool, "reason": "brief explanation if true"}`;

    const response = await this.backend.generate(prompt, {
      maxTokens: 1024,
      timeoutMs: this.config.timeoutMs,
    });

    try {
      const cleaned = response.replace(/```json\s*/g, '').replace(/```\s*/g, '');
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const result = JSON.parse(jsonMatch[0]);
        return {
          isCodeChangePermissionError: result.isCodeChangePermissionError === true,
          reason: result.reason,
        };
      }
    } catch (parseError) {
      console.warn(`[ClassificationService] Failed to parse permission failure detection: ${response.substring(0, 200)}`);
    }

    return { isCodeChangePermissionError: false };
  }

  /**
   * Detect if Claude's output indicates trying to modify files in unsupported repos
   */
  async detectUnsupportedRepoChange(output: string): Promise<UnsupportedRepoCheck> {
    if (!this.config.enabled) {
      return { isUnsupportedRepo: false };
    }

    const unsupportedRepoPattern = /\b(live-web|live-os|back-office-go|pwcc)\b/i;
    if (!unsupportedRepoPattern.test(output)) {
      return { isUnsupportedRepo: false };
    }

    try {
      const result = await this.llmDetectUnsupportedRepoChange(output);
      if (result.isUnsupportedRepo) {
        console.log(`[ClassificationService] Detected unsupported repo change attempt: ${result.repoName} - ${result.reason}`);
      }
      return result;
    } catch (error) {
      console.warn(`[ClassificationService] Unsupported repo detection failed: ${error}`);
      return { isUnsupportedRepo: false };
    }
  }

  private async llmDetectUnsupportedRepoChange(output: string): Promise<UnsupportedRepoCheck> {
    const prompt = `Analyze if this AI assistant response indicates it is trying to MODIFY code files in these unsupported repositories:
- live-web
- live-os
- back-office-go
- pwcc

Return isUnsupportedRepo=true if Claude says things like:
- "I'll edit live-web/src/..."
- "Let me modify the file in back-office-go..."
- "I'm going to update live-os/..."
- "I'll make changes to pwcc/..."
- Using Edit or Write tools on these repos

Return isUnsupportedRepo=false if Claude is just:
- Reading or analyzing files from these repos
- Suggesting what changes SHOULD be made without actually doing them
- Mentioning these repos in investigation context
- Describing code in these repos without modifying

Response to analyze:
"""
${output.substring(0, 2000)}
"""

Respond with ONLY JSON: {"isUnsupportedRepo": bool, "repoName": "name if true", "reason": "brief explanation if true"}`;

    const response = await this.backend.generate(prompt, {
      maxTokens: 1024,
      timeoutMs: this.config.timeoutMs,
    });

    try {
      const cleaned = response.replace(/```json\s*/g, '').replace(/```\s*/g, '');
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const result = JSON.parse(jsonMatch[0]);
        return {
          isUnsupportedRepo: result.isUnsupportedRepo === true,
          repoName: result.repoName,
          reason: result.reason,
        };
      }
    } catch (parseError) {
      console.warn(`[ClassificationService] Failed to parse unsupported repo detection: ${response.substring(0, 200)}`);
    }

    return { isUnsupportedRepo: false };
  }
}

// Singleton instance
let classificationServiceInstance: ClassificationService | null = null;

export function getClassificationService(config?: Partial<ClassificationConfig>, backend?: GuardLLMBackend): ClassificationService {
  if (!classificationServiceInstance) {
    classificationServiceInstance = new ClassificationService(config, backend);
  }
  return classificationServiceInstance;
}
