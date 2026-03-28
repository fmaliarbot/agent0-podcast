/**
 * Guard Service - Facade
 *
 * This file provides backward compatibility by delegating to the split services:
 * - SecurityGuard: Input/output validation for security
 * - ClassificationService: Query and response classification
 * - SlackFormatter: Slack-specific output formatting
 *
 * New code should import directly from the specific services:
 * - import { getSecurityGuard } from './security'
 * - import { getClassificationService } from './classification'
 * - import { getSlackFormatter } from './slack-formatter'
 */

import { SecurityGuard, getSecurityGuard, SecurityResult, WarmupError } from './security';
import {
  ClassificationService,
  getClassificationService,
  QueryClassification,
  ClaudeResponseClassification,
  UserFollowupClassification,
  CodeChangePermissionCheck,
  UnsupportedRepoCheck,
  UserFollowupType,
} from './classification';
import { SlackFormatter, getSlackFormatter } from './slack-formatter';
import { createGuardBackend } from './llm-backend';

// Re-export types from split services for backward compatibility
export type {
  SecurityResult as GuardResult,
  WarmupError,
  QueryClassification,
  ClaudeResponseClassification,
  UserFollowupClassification,
  UserFollowupType,
  CodeChangePermissionCheck,
  UnsupportedRepoCheck,
};

export interface GuardConfig {
  timeoutMs: number;
  enabled: boolean;
}

/**
 * GuardService - Facade class that delegates to split services
 *
 * Creates a shared LLM backend and passes it to both SecurityGuard
 * and ClassificationService so they use the same provider (Haiku or Ollama).
 */
export class GuardService {
  private securityGuard: SecurityGuard;
  private classificationService: ClassificationService;
  private slackFormatter: SlackFormatter;

  constructor(config: Partial<GuardConfig> = {}) {
    const backend = createGuardBackend();
    this.securityGuard = getSecurityGuard(config, backend);
    this.classificationService = getClassificationService(config, backend);
    this.slackFormatter = getSlackFormatter();

    console.log(`[Guard] Initialized facade with ${backend.provider} backend`);
  }

  // ============================================================
  // Security methods - delegate to SecurityGuard
  // ============================================================

  async isAvailable(): Promise<boolean> {
    return this.securityGuard.isAvailable();
  }

  async warmup(): Promise<boolean> {
    return this.securityGuard.warmup();
  }

  getWarmupError(): WarmupError {
    return this.securityGuard.getWarmupError();
  }

  async validateInput(input: string, userId?: string): Promise<SecurityResult> {
    return this.securityGuard.validateInput(input, userId);
  }

  async validateOutput(output: string): Promise<SecurityResult> {
    return this.securityGuard.validateOutput(output);
  }

  async llmValidateOutput(output: string): Promise<{ safe: boolean; reason?: string }> {
    return this.securityGuard.llmValidateOutput(output);
  }

  // ============================================================
  // Classification methods - delegate to ClassificationService
  // ============================================================

  async classifyQuery(input: string): Promise<QueryClassification> {
    return this.classificationService.classifyQuery(input);
  }

  async classifyClaudeResponse(response: string): Promise<ClaudeResponseClassification> {
    return this.classificationService.classifyClaudeResponse(response);
  }

  async classifyUserFollowup(
    userMessage: string,
    currentState: 'investigating' | 'planning_discussion' | 'ready_to_implement'
  ): Promise<UserFollowupClassification> {
    return this.classificationService.classifyUserFollowup(userMessage, currentState);
  }

  async detectCodeChangePermissionFailure(output: string): Promise<CodeChangePermissionCheck> {
    return this.classificationService.detectCodeChangePermissionFailure(output);
  }

  async detectUnsupportedRepoChange(output: string): Promise<UnsupportedRepoCheck> {
    return this.classificationService.detectUnsupportedRepoChange(output);
  }

  // ============================================================
  // Formatting methods - delegate to SlackFormatter
  // ============================================================

  redactSensitiveData(output: string): string {
    return this.slackFormatter.redactSensitiveData(output);
  }

  transformMarkdownTables(output: string): string {
    return this.slackFormatter.transformMarkdownTables(output);
  }

  processOutputForSlack(output: string): string {
    return this.slackFormatter.processOutputForSlack(output);
  }
}

// Export singleton for easy use
let guardInstance: GuardService | null = null;

export function getGuard(config?: Partial<GuardConfig>): GuardService {
  if (!guardInstance) {
    guardInstance = new GuardService(config);
  }
  return guardInstance;
}

// Re-export the split services for direct use
export { SecurityGuard, getSecurityGuard } from './security';
export { ClassificationService, getClassificationService } from './classification';
export { SlackFormatter, getSlackFormatter } from './slack-formatter';
