/**
 * Command Construction Tests
 *
 * These tests validate that each CLI runner builds the correct command-line
 * arguments. This catches mistakes like:
 * - Wrong flags for modes (investigation vs coding)
 * - Missing required flags (--json, --print, etc.)
 * - Incorrect prompt passing mechanism (stdin vs positional arg)
 * - Wrong sandbox/permission flags
 *
 * These tests do NOT spawn actual CLI processes - they just verify the
 * command construction logic.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Import the runner classes to test their command building
import { ClaudeRunner } from '../daemon/runners/claude/runner';
import { CodexRunner } from '../daemon/runners/codex/runner';
import { RunnerConfig } from '../daemon/runners/types';

// Mock fs for Landlock detection in CodexRunner
vi.mock('fs', async () => {
  const actual = await vi.importActual('fs');
  return {
    ...actual,
    existsSync: (path: string) => {
      // Return false for Landlock paths to simulate Docker environment
      if (path.includes('landlock') || path.includes('lsm')) {
        return false;
      }
      return (actual as any).existsSync(path);
    },
  };
});

describe('ClaudeRunner Command Construction', () => {
  let runner: ClaudeRunner;

  beforeEach(() => {
    runner = new ClaudeRunner({
      logsDir: '/tmp/logs',
      timeoutMs: 60000,
      dangerouslySkipPermissions: true,
    });
  });

  describe('Investigation mode (read-only)', () => {
    const baseConfig: RunnerConfig = {
      sessionId: 'test-123',
      worktreePath: '/repos/live-api',
      prompt: 'test prompt',
      app: 'live-api' as any,
      mode: 'investigation',
    };

    it('includes --print flag for non-interactive mode', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      expect(args).toContain('--print');
    });

    it('includes --output-format stream-json for structured output', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      expect(args).toContain('--output-format');
      expect(args).toContain('stream-json');
    });

    it('includes --session-id for session tracking', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      expect(args).toContain('--session-id');
      expect(args).toContain('test-123');
    });

    it('blocks Edit in investigation mode, scopes Write to session dir', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      const disallowedIdx = args.indexOf('--disallowedTools');
      const disallowedTools = args[disallowedIdx + 1];
      expect(disallowedTools).toContain('Edit');
      expect(disallowedTools).not.toContain('Write');

      const allowedIdx = args.indexOf('--allowedTools');
      const allowedTools = args[allowedIdx + 1];
      expect(allowedTools).toMatch(/Write\(\/\/repos\/sessions\/investigation-[a-z0-9-]+\/\*\*\)/);
    });

    it('includes --dangerously-skip-permissions when configured', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      expect(args).toContain('--dangerously-skip-permissions');
    });
  });

  describe('Coding mode (edit enabled)', () => {
    const codingConfig: RunnerConfig = {
      sessionId: 'test-123',
      worktreePath: '/repos/live-api',
      prompt: 'test prompt',
      app: 'live-api' as any,
      mode: 'coding',
    };

    it('does NOT block Edit/Write tools in coding mode', () => {
      const { args } = (runner as any).buildStartCommand(codingConfig, 'system prompt');
      // Either no --disallowedTools flag, or it doesn't include Edit/Write
      const disallowedIdx = args.indexOf('--disallowedTools');
      if (disallowedIdx !== -1) {
        const disallowedTools = args[disallowedIdx + 1];
        expect(disallowedTools).not.toContain('Edit');
        expect(disallowedTools).not.toContain('Write');
      }
    });
  });

  describe('Resume command', () => {
    it('includes --resume flag with session ID', () => {
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'resume-session-xyz',
        prompt: 'follow up prompt',
        worktreePath: '/repos/live-api',
      });

      expect(args).toContain('--resume');
      expect(args).toContain('resume-session-xyz');
    });

    it('includes --print flag for non-interactive resume', () => {
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'resume-session-xyz',
        prompt: 'follow up prompt',
        worktreePath: '/repos/live-api',
      });

      expect(args).toContain('--print');
    });

    it('detects coding session from -coding- in worktreePath and sets allowedTools', () => {
      // This test catches the bug where coding session follow-ups were blocked
      // because the resume command didn't detect coding sessions properly
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'coding-session-abc',
        prompt: 'follow up prompt',
        worktreePath: '/repos/sessions/live-api-coding-90512484',
      });

      // Should include allowedTools with base coding tools (language-specific tools like mix come from skills manifest)
      expect(args).toContain('--allowedTools');
      const allowedIdx = args.indexOf('--allowedTools');
      const allowedTools = args[allowedIdx + 1];
      expect(allowedTools).toContain('Bash(git:*)');
      expect(allowedTools).toContain('Bash(npm:*)');

      // Should NOT have Edit/Write in disallowedTools
      const disallowedIdx = args.indexOf('--disallowedTools');
      const disallowedTools = args[disallowedIdx + 1];
      expect(disallowedTools).not.toContain('Edit');
      expect(disallowedTools).not.toContain('Write');
    });

    it('detects coding session from -inv- in worktreePath (legacy pattern)', () => {
      // Legacy pattern: -inv- instead of -coding-
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'coding-session-abc',
        prompt: 'follow up prompt',
        worktreePath: '/repos/sessions/live-api-inv-abc12345',
      });

      // Should include allowedTools for coding (language-specific tools like mix come from skills manifest)
      expect(args).toContain('--allowedTools');
      const allowedIdx = args.indexOf('--allowedTools');
      const allowedTools = args[allowedIdx + 1];
      expect(allowedTools).toContain('Bash(git:*)');
    });

    it('scopes Write to session dir for investigation resume', () => {
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'inv-session-xyz',
        prompt: 'follow up prompt',
        worktreePath: '/repos/live-api',
      });

      const allowedIdx = args.indexOf('--allowedTools');
      expect(allowedIdx).not.toBe(-1);
      const allowedTools = args[allowedIdx + 1];
      expect(allowedTools).toContain('Write(//repos/sessions/investigation-inv-sess/**)');
      expect(allowedTools).not.toContain('Bash(mix:*)');
      expect(allowedTools).not.toContain('Bash(elixir:*)');

      const disallowedIdx = args.indexOf('--disallowedTools');
      const disallowed = args[disallowedIdx + 1];
      expect(disallowed).toContain('Edit');
      expect(disallowed).not.toContain('Write');
    });

    it('planning mode: allows Write scoped to plans worktree, blocks Edit', () => {
      const plansWorktree = '/repos/sessions/plans-abc12345';
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'plan-session-xyz',
        prompt: 'create the plan',
        worktreePath: '/repos/live-api',
        additionalDirs: [plansWorktree],
        allowEdit: true,
      });

      const disallowedIdx = args.indexOf('--disallowedTools');
      expect(disallowedIdx).not.toBe(-1);
      const disallowed = args[disallowedIdx + 1];
      expect(disallowed).toContain('Edit');
      expect(disallowed).not.toContain('Write');

      const allowedIdx = args.indexOf('--allowedTools');
      expect(allowedIdx).not.toBe(-1);
      const allowed = args[allowedIdx + 1];
      expect(allowed).toContain(`Write(//${plansWorktree.replace(/^\//, '')}/**)`);
      expect(allowed).not.toContain('plans-write.sh');
      expect(allowed).not.toContain('Bash(mix:*)');
    });

    it('planning mode: Write scope uses absolute path from plans worktree', () => {
      const plansWorktree = '/repos/sessions/plans-deadbeef';
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'plan-session-xyz',
        prompt: 'create the plan',
        worktreePath: '/repos/live-api',
        additionalDirs: [plansWorktree],
        allowEdit: true,
      });

      const allowedIdx = args.indexOf('--allowedTools');
      const allowed = args[allowedIdx + 1];
      expect(allowed).toContain('Write(//repos/sessions/plans-deadbeef/**)');
      expect(allowed).not.toContain('Write(//repos/live-api');
    });
  });

  describe('Prompt passing', () => {
    const baseConfig: RunnerConfig = {
      sessionId: 'test-123',
      worktreePath: '/repos/live-api',
      prompt: 'this is my test prompt',
      app: 'live-api' as any,
      mode: 'investigation',
    };

    it('does NOT include prompt in args (Claude uses stdin)', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      // Claude receives prompt via stdin, not as positional arg
      expect(args).not.toContain('this is my test prompt');
    });
  });

  describe('System prompt', () => {
    const baseConfig: RunnerConfig = {
      sessionId: 'test-123',
      worktreePath: '/repos/live-api',
      prompt: 'test prompt',
      app: 'live-api' as any,
      mode: 'investigation',
    };

    it('includes --append-system-prompt flag', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'You are a helpful assistant');
      expect(args).toContain('--append-system-prompt');
    });
  });
});

describe('CodexRunner Command Construction', () => {
  let runner: CodexRunner;

  beforeEach(() => {
    runner = new CodexRunner({
      logsDir: '/tmp/logs',
      timeoutMs: 60000,
      dangerouslySkipPermissions: true,
    });
  });

  describe('Investigation mode (read-only)', () => {
    const baseConfig: RunnerConfig = {
      sessionId: 'test-123',
      worktreePath: '/repos/live-api',
      prompt: 'test prompt',
      app: 'live-api' as any,
      mode: 'investigation',
    };

    it('uses exec subcommand for non-interactive mode', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      expect(args[0]).toBe('exec');
    });

    it('includes --json flag for structured output', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      expect(args).toContain('--json');
    });

    it('uses --sandbox read-only in investigation mode', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      expect(args).toContain('--sandbox');
      const sandboxIdx = args.indexOf('--sandbox');
      expect(args[sandboxIdx + 1]).toBe('read-only');
    });

    it('includes --cd flag for working directory', () => {
      const config: RunnerConfig = {
        ...baseConfig,
        worktreePath: '/repos/sessions/live-api-inv-abc',
      };
      const { args } = (runner as any).buildStartCommand(config, 'system prompt');

      expect(args).toContain('--cd');
      const cdIdx = args.indexOf('--cd');
      expect(args[cdIdx + 1]).toBe('/repos/sessions/live-api-inv-abc');
    });

    it('includes --dangerously-bypass-approvals-and-sandbox when configured', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      // In Docker (no Landlock), this flag is used
      expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    });
  });

  describe('Coding mode (edit enabled)', () => {
    const codingConfig: RunnerConfig = {
      sessionId: 'test-123',
      worktreePath: '/repos/live-api',
      prompt: 'test prompt',
      app: 'live-api' as any,
      mode: 'coding',
    };

    it('uses --dangerously-bypass-approvals-and-sandbox in Docker (no Landlock)', () => {
      const { args } = (runner as any).buildStartCommand(codingConfig, 'system prompt');
      // In Docker without Landlock, we bypass sandbox entirely
      expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    });

    it('does NOT use --sandbox read-only in coding mode', () => {
      const { args } = (runner as any).buildStartCommand(codingConfig, 'system prompt');
      const sandboxIdx = args.indexOf('--sandbox');
      if (sandboxIdx !== -1) {
        expect(args[sandboxIdx + 1]).not.toBe('read-only');
      }
    });
  });

  describe('Prompt passing', () => {
    const baseConfig: RunnerConfig = {
      sessionId: 'test-123',
      worktreePath: '/repos/live-api',
      prompt: 'this is my test prompt',
      app: 'live-api' as any,
      mode: 'investigation',
    };

    it('includes prompt as final positional argument', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'system prompt');
      // Codex requires prompt as positional argument (not stdin like Claude)
      expect(args[args.length - 1]).toBe('this is my test prompt');
    });
  });

  describe('System prompt injection', () => {
    const baseConfig: RunnerConfig = {
      sessionId: 'test-123',
      worktreePath: '/repos/live-api',
      prompt: 'test prompt',
      app: 'live-api' as any,
      mode: 'investigation',
    };

    it('includes system prompt via --config developer_instructions', () => {
      const { args } = (runner as any).buildStartCommand(baseConfig, 'You are a helpful assistant');
      expect(args).toContain('--config');
      const configIdx = args.indexOf('--config');
      expect(args[configIdx + 1]).toContain('developer_instructions=');
      expect(args[configIdx + 1]).toContain('You are a helpful assistant');
    });
  });

  describe('Resume command', () => {
    it('uses --last flag to resume previous session', () => {
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'resume-session-xyz',
        prompt: 'follow up prompt',
        worktreePath: '/repos/live-api',
      });

      expect(args).toContain('--last');
    });

    it('includes prompt as positional argument in resume (after --)', () => {
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'resume-session-xyz',
        prompt: 'follow up prompt',
        worktreePath: '/repos/live-api',
      });

      expect(args).toContain('--');
      expect(args[args.length - 1]).toBe('follow up prompt');
    });

    it('includes sandbox bypass when Landlock not available (e.g. Docker)', () => {
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'resume-session-xyz',
        prompt: 'follow up',
        worktreePath: '/repos/live-api',
      });
      // Mock makes Landlock unavailable -> same as buildStartCommand in Docker
      expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    });

    it('includes exec resume subcommand', () => {
      const { args } = (runner as any).buildResumeCommand({
        sessionId: 'resume-session-xyz',
        prompt: 'follow up prompt',
        worktreePath: '/repos/live-api',
      });

      expect(args[0]).toBe('exec');
      expect(args[1]).toBe('resume');
    });
  });
});

/**
 * Template for Cursor CLI tests - to be implemented in Phase 3
 *
 * These tests will catch the same classes of bugs we hit with Codex:
 * - Wrong sandbox/mode flags
 * - Prompt passing mechanism
 * - System prompt injection
 * - Resume command structure
 */
describe.skip('CursorRunner Command Construction', () => {
  describe('Investigation mode (read-only)', () => {
    it.todo('includes --print flag for non-interactive mode');
    it.todo('includes --output-format json for structured output');
    it.todo('uses --mode=ask for read-only exploration');
  });

  describe('Coding mode (edit enabled)', () => {
    it.todo('uses --mode=plan for edit-enabled mode');
  });

  describe('System prompt injection', () => {
    it.todo('prepareSession writes .cursorrules file');
  });

  describe('Prompt passing', () => {
    it.todo('verifies how Cursor receives prompts');
  });

  describe('Resume command', () => {
    it.todo('includes --resume flag with thread ID');
  });
});
