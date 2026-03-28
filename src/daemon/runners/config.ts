/**
 * CLI Runner Configuration
 *
 * Provider registry and configuration for CLI runners.
 */

import { CLIProvider } from './types';

/**
 * Configuration for a CLI tool
 */
export interface CLIToolConfig {
  provider: CLIProvider;
  path: string;
  model?: string;
  enabled: boolean;
}

/**
 * Session mode for selecting the appropriate runner
 */
export type SessionMode = 'investigation' | 'coding';

/**
 * Get the default provider from environment
 */
export function getDefaultProvider(): CLIProvider {
  return (process.env.CLI_PROVIDER as CLIProvider) || 'claude';
}

/**
 * Get the provider for a specific mode
 *
 * Environment variables:
 * - CLI_PROVIDER_INVESTIGATION: Provider for investigations (default: CLI_PROVIDER or 'claude')
 * - CLI_PROVIDER_CODING: Provider for coding agents (default: CLI_PROVIDER or 'claude')
 * - CLI_PROVIDER: Default provider if mode-specific not set
 */
export function getProviderForMode(mode: SessionMode): CLIProvider {
  const defaultProvider = getDefaultProvider();

  if (mode === 'investigation') {
    return (process.env.CLI_PROVIDER_INVESTIGATION as CLIProvider) || defaultProvider;
  }

  if (mode === 'coding') {
    return (process.env.CLI_PROVIDER_CODING as CLIProvider) || defaultProvider;
  }

  return defaultProvider;
}

/**
 * Get configuration for all available CLI tools
 */
export function getCLIToolConfigs(): Map<CLIProvider, CLIToolConfig> {
  const configs = new Map<CLIProvider, CLIToolConfig>();

  // Claude CLI
  configs.set('claude', {
    provider: 'claude',
    path: process.env.CLAUDE_PATH || '/opt/homebrew/bin/claude',
    model: process.env.CLAUDE_MODEL || 'opus',
    enabled: true,  // Always enabled as default
  });

  // Codex CLI (Phase 2)
  // Note: Codex CLI can authenticate via ChatGPT login (no API key needed)
  // or via OPENAI_API_KEY for API access
  if (process.env.CODEX_PATH || process.env.CODEX_ENABLED === 'true') {
    configs.set('codex', {
      provider: 'codex',
      path: process.env.CODEX_PATH || 'codex',
      model: process.env.CODEX_MODEL, // Let Codex CLI use its default if not specified
      enabled: true,
    });
  }

  // Cursor CLI (Phase 3)
  if (process.env.CURSOR_PATH) {
    configs.set('cursor', {
      provider: 'cursor',
      path: process.env.CURSOR_PATH,
      model: process.env.CURSOR_MODEL,
      enabled: true,
    });
  }

  return configs;
}

/**
 * Get multi-model configuration
 */
export function getMultiModelConfig(): {
  enabled: boolean;
  providers: CLIProvider[];
} {
  const enabled = process.env.MULTI_MODEL_ENABLED === 'true';
  const providers = (process.env.MULTI_MODEL_PROVIDERS || 'claude,codex')
    .split(',')
    .map(p => p.trim() as CLIProvider);

  return { enabled, providers };
}
