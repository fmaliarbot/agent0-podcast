/**
 * Claude Runner
 *
 * BACKWARD COMPATIBILITY MODULE
 * Re-exports from the new runners architecture.
 *
 * For new code, import from './runners' instead:
 *   import { ClaudeRunner, createRunner } from './runners';
 */

// Re-export everything from the new location
export { ClaudeRunner } from './runners/claude/runner';
export type { ClaudeRunnerConfig } from './runners/claude/runner';

// Re-export types with legacy names
export type {
  SessionContext,
  CoordinatorContext,
  RunnerChunk as StreamChunk,
  RunnerSession as ClaudeSession,
} from './runners/types';

// Re-export factory functions
export { createRunner, getDefaultRunner } from './runners/factory';
