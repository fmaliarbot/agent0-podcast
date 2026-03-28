/**
 * Runner Factory
 *
 * Creates CLI runners by provider type.
 * Supports dynamic provider registration for extensibility.
 */

import { CLIProvider, ICLIRunner } from './types';
import { ClaudeRunner, ClaudeRunnerConfig } from './claude/runner';
import { CodexRunner, CodexRunnerConfig } from './codex/runner';
import { getDefaultProvider, getCLIToolConfigs, getProviderForMode, SessionMode } from './config';

/**
 * Factory function type for creating runners
 */
type RunnerFactory = (config?: any) => ICLIRunner;

/**
 * Registry of runner factories by provider
 */
const runnerFactories = new Map<CLIProvider, RunnerFactory>();

// Register Claude runner factory
runnerFactories.set('claude', (config?: Partial<ClaudeRunnerConfig>) => {
  return new ClaudeRunner(config);
});

// Register Codex runner factory
runnerFactories.set('codex', (config?: Partial<CodexRunnerConfig>) => {
  return new CodexRunner(config);
});

/**
 * Register a custom runner factory
 */
export function registerRunner(provider: CLIProvider, factory: RunnerFactory): void {
  runnerFactories.set(provider, factory);
}

/**
 * Create a runner for the specified provider
 */
export function createRunner(provider?: CLIProvider, config?: any): ICLIRunner {
  const selectedProvider = provider || getDefaultProvider();
  const factory = runnerFactories.get(selectedProvider);

  if (!factory) {
    throw new Error(`No runner registered for provider: ${selectedProvider}`);
  }

  // Merge CLI tool config with provided config
  const toolConfigs = getCLIToolConfigs();
  const toolConfig = toolConfigs.get(selectedProvider);

  const mergedConfig = {
    ...toolConfig,
    ...config,
  };

  return factory(mergedConfig);
}

/**
 * Get list of available providers
 */
export function getAvailableProviders(): CLIProvider[] {
  return Array.from(runnerFactories.keys());
}

/**
 * Check if a provider is registered
 */
export function isProviderRegistered(provider: CLIProvider): boolean {
  return runnerFactories.has(provider);
}

/**
 * Singleton instance for default runner
 */
let defaultRunner: ICLIRunner | null = null;

/**
 * Get or create the default runner instance
 */
export function getDefaultRunner(config?: any): ICLIRunner {
  if (!defaultRunner) {
    defaultRunner = createRunner(undefined, config);
  }
  return defaultRunner;
}

/**
 * Reset the default runner (for testing)
 */
export function resetDefaultRunner(): void {
  defaultRunner = null;
}

/**
 * Mode-specific runner instances
 */
const modeRunners = new Map<SessionMode, ICLIRunner>();

/**
 * Create or get a runner for a specific mode
 *
 * Uses environment variables:
 * - CLI_PROVIDER_INVESTIGATION: Provider for investigations
 * - CLI_PROVIDER_CODING: Provider for coding agents
 */
export function createRunnerForMode(mode: SessionMode, config?: any): ICLIRunner {
  // Check if we already have a runner for this mode
  const existingRunner = modeRunners.get(mode);
  if (existingRunner) {
    return existingRunner;
  }

  // Get provider for this mode
  const provider = getProviderForMode(mode);
  const runner = createRunner(provider, config);

  // Cache the runner
  modeRunners.set(mode, runner);

  return runner;
}

/**
 * Get the provider that will be used for a given mode
 */
export function getProviderForModeInfo(mode: SessionMode): CLIProvider {
  return getProviderForMode(mode);
}

/**
 * Reset mode runners (for testing)
 */
export function resetModeRunners(): void {
  modeRunners.clear();
}
