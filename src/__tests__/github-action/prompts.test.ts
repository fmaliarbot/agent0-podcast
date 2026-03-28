import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  buildInvestigationPrompt,
  buildPRTemplateInstructions,
  buildReviewResponsePrompt,
  buildSystemPromptAppendix,
  loadLearnings,
} from '../../github-action/prompts';
import { ActionConfig, DatadogError, ReviewComment } from '../../github-action/types';

const FIXTURES_DIR = join(__dirname, 'fixtures');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(overrides: Partial<ActionConfig> = {}): ActionConfig {
  return {
    runMode: 'cron',
    datadogService: 'live-api',
    datadogSources: ['error_tracking'],
    datadogTags: [],
    datadogApiKey: 'test-key',
    datadogAppKey: 'test-app-key',
    datadogSite: 'datadoghq.com',
    anthropicApiKey: 'test-anthropic-key',
    githubToken: 'test-gh-token',
    githubRepo: 'fanatics-live/live-api',
    repoPath: '/workspace',
    claudeModel: 'opus',
    maxErrors: 1,
    maxBudgetPerError: 5,
    maxBudgetPerRun: 10,
    maxReviewRounds: 2,
    timeWindowHours: 24,
    debug: false,
    linearApiKey: 'lin_test_key',
    linearTeamKey: 'ROB',
    ...overrides,
  };
}

function makeError(overrides: Partial<DatadogError> = {}): DatadogError {
  return {
    id: 'err-001',
    source: 'error_tracking',
    title: 'NilError in UserController.show',
    message: 'nil value encountered for user.email',
    stackTrace: '(live_api 0.1.0) lib/zero/accounts.ex:42: Zero.Accounts.get_user!/1',
    service: 'live-api',
    resource: 'GET /api/users/:id',
    count: 42,
    firstSeen: '2026-02-09T10:00:00Z',
    lastSeen: '2026-02-10T08:30:00Z',
    tags: ['env:production'],
    fingerprint: 'fp-abc123',
    errorTrackingUrl: 'https://app.datadoghq.com/errors/err-001',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// buildInvestigationPrompt
// ---------------------------------------------------------------------------

describe('buildInvestigationPrompt', () => {
  it('includes all error fields when populated', () => {
    const prompt = buildInvestigationPrompt(makeError(), makeConfig(), 'ROB-456');
    expect(prompt).toContain('NilError in UserController.show');
    expect(prompt).toContain('live-api');
    expect(prompt).toContain('42');
    expect(prompt).toContain('GET /api/users/:id');
    expect(prompt).toContain('https://app.datadoghq.com/errors/err-001');
    expect(prompt).toContain('nil value encountered for user.email');
    expect(prompt).toContain('lib/zero/accounts.ex');
    expect(prompt).toContain('env:production');
  });

  it('handles minimal error fields gracefully', () => {
    const error = makeError({
      stackTrace: undefined,
      resource: undefined,
      errorTrackingUrl: undefined,
      tags: [],
    });
    const prompt = buildInvestigationPrompt(error, makeConfig(), 'ROB-456');
    expect(prompt).toContain('NilError in UserController.show');
    expect(prompt).not.toContain('Stack trace');
    expect(prompt).not.toContain('Resource/Endpoint');
    expect(prompt).not.toContain('Tags');
  });

  it('includes PR template instructions', () => {
    const prompt = buildInvestigationPrompt(makeError(), makeConfig(), 'ROB-456');
    expect(prompt).toContain('agent0-error-id: fp-abc123');
    expect(prompt).toContain('agent0-error');
  });

  it('includes Linear ticket ID', () => {
    const prompt = buildInvestigationPrompt(makeError(), makeConfig(), 'ROB-456');
    expect(prompt).toContain('**Linear Ticket**: ROB-456');
  });

  it('instructs Claude to output findings to stdout instead of creating GH issues', () => {
    const prompt = buildInvestigationPrompt(makeError(), makeConfig(), 'ROB-456');
    expect(prompt).toContain('Do NOT create a GitHub issue');
    expect(prompt).toContain('orchestrator will update the Linear ticket');
    expect(prompt).toContain('DECISION GATE did not pass');
    expect(prompt).not.toContain('needs-investigation');
    expect(prompt).not.toContain('gh issue create');
  });

  it('includes structured bail investigation template with service analysis section', () => {
    const prompt = buildInvestigationPrompt(makeError(), makeConfig(), 'ROB-456');
    expect(prompt).toContain('Root Cause Analysis');
    expect(prompt).toContain('Codebase Analysis');
    expect(prompt).toContain('Framework Analysis');
    expect(prompt).toContain('Service/Integration Analysis');
    expect(prompt).toContain('Why This Needs Human Attention');
    expect(prompt).toContain('Suggested Next Steps');
  });

  it('includes bail instructions before PR template instructions', () => {
    const prompt = buildInvestigationPrompt(makeError(), makeConfig(), 'ROB-456');
    const bailIdx = prompt.indexOf('DECISION GATE did not pass');
    const prIdx = prompt.indexOf('agent0-error-id:');
    expect(bailIdx).toBeGreaterThan(-1);
    expect(prIdx).toBeGreaterThan(-1);
    expect(bailIdx).toBeLessThan(prIdx);
  });
});

// ---------------------------------------------------------------------------
// buildReviewResponsePrompt
// ---------------------------------------------------------------------------

describe('buildReviewResponsePrompt', () => {
  it('includes inline review comments', () => {
    const comments: ReviewComment[] = [
      {
        id: 1,
        user: { login: 'reviewer' },
        body: 'Handle the nil case here',
        path: 'lib/zero/accounts.ex',
        line: 42,
        created_at: '2026-02-10T10:00:00Z',
        diff_hunk: '+ def get_user!(id), do: Repo.get!(User, id)',
      },
    ];
    const prompt = buildReviewResponsePrompt(comments, 123);
    expect(prompt).toContain('PR #123');
    expect(prompt).toContain('reviewer');
    expect(prompt).toContain('lib/zero/accounts.ex');
    expect(prompt).toContain(':42');
    expect(prompt).toContain('Handle the nil case here');
    expect(prompt).toContain('get_user!(id)');
  });

  it('handles comments without file path', () => {
    const comments: ReviewComment[] = [
      {
        id: 2,
        user: { login: 'reviewer' },
        body: 'Overall looks good but consider adding tests',
        created_at: '2026-02-10T10:00:00Z',
      },
    ];
    const prompt = buildReviewResponsePrompt(comments, 456);
    expect(prompt).toContain('reviewer');
    expect(prompt).toContain('adding tests');
    expect(prompt).not.toContain('undefined');
  });
});

// ---------------------------------------------------------------------------
// buildSystemPromptAppendix
// ---------------------------------------------------------------------------

describe('buildSystemPromptAppendix', () => {
  it('includes mandatory investigation protocol with all step markers', () => {
    const appendix = buildSystemPromptAppendix(makeError(), makeConfig(), 'ROB-456');
    expect(appendix).toContain('MANDATORY INVESTIGATION PROTOCOL');
    expect(appendix).toContain('CRASH SITE');
    expect(appendix).toContain('TRACE BACKWARDS');
    expect(appendix).toContain('COMPARE');
    expect(appendix).toContain('FIX LAYER');
    expect(appendix).toContain('WHY-1:');
    expect(appendix).toContain('COMPARISON:');
    expect(appendix).toContain('CANONICAL PATTERN:');
    expect(appendix).toContain('FIX BELONGS IN:');
    expect(appendix).toContain('NOT AT CRASH SITE BECAUSE:');
    expect(appendix).toContain('ROOT CAUSE:');
    expect(appendix).toContain('orchestrator will REJECT your PR');
  });

  it('includes service boundary investigation guidance in trace-backwards step', () => {
    const appendix = buildSystemPromptAppendix(makeError(), makeConfig(), 'ROB-456');
    expect(appendix).toContain('SERVICE BOUNDARY CHECK');
    expect(appendix).toContain('SERVICE BOUNDARY:');
    expect(appendix).toContain('retry');
    expect(appendix).toContain('client module');
    expect(appendix).toContain('integration');
  });

  it('includes decision gate section', () => {
    const appendix = buildSystemPromptAppendix(makeError(), makeConfig(), 'ROB-456');
    expect(appendix).toContain('DECISION GATE');
    expect(appendix).toContain('ROOT CAUSE');
    expect(appendix).toContain('FIX LAYER');
    expect(appendix).toContain('CONSISTENCY');
    expect(appendix).toContain('FRAMEWORK');
    expect(appendix).toContain('SAFETY');
    expect(appendix).toContain('SCOPE');
    expect(appendix).toContain('BAIL CRITERIA');
  });

  it('includes fix quality rules section with service boundary self-review', () => {
    const appendix = buildSystemPromptAppendix(makeError(), makeConfig(), 'ROB-456');
    expect(appendix).toContain('FIX QUALITY');
    expect(appendix).toContain('Minimal diff');
    expect(appendix).toContain('Correct over defensive');
    expect(appendix).toContain('SELF-REVIEW');
    expect(appendix).toContain('upstream service returns');
    expect(appendix).toContain('retry logic');
  });

  it('includes Linear ticket ID in branch naming', () => {
    const appendix = buildSystemPromptAppendix(makeError(), makeConfig(), 'ROB-456');
    expect(appendix).toContain('GIT CONVENTIONS');
    expect(appendix).toContain('agent0/rob-456-');
    expect(appendix).toContain('MUST use this exact ticket ID prefix');
    expect(appendix).toContain('gh pr merge --auto --squash');
    expect(appendix).toContain('VERIFICATION');
  });

  it('requires conventional commit format with lowercase for both commits and PR title', () => {
    const appendix = buildSystemPromptAppendix(makeError(), makeConfig(), 'ROB-456');
    // Commits must be lowercase conventional format
    expect(appendix).toContain('lowercase type prefix, lowercase description');
    // PR title must follow the same rule
    expect(appendix).toContain('PR title: MUST follow the same conventional commit format');
    // Includes correct/wrong examples
    expect(appendix).toContain('Correct: fix: handle pending order error');
    expect(appendix).toContain('Wrong:   Fix: Handle pending order error');
  });

  it('marks verification as a mandatory gate with formatter emphasis', () => {
    const appendix = buildSystemPromptAppendix(makeError(), makeConfig(), 'ROB-456');
    // Verification is a mandatory gate, not optional
    expect(appendix).toContain('MANDATORY GATE');
    // Formatter is not optional
    expect(appendix).toContain('This is NOT optional');
    expect(appendix).toContain('CI will reject unformatted code');
    // Must check git diff after formatting
    expect(appendix).toContain('git diff');
    // Critical reminder at the end
    expect(appendix).toContain('Do NOT skip the formatter step');
  });
});

// ---------------------------------------------------------------------------
// buildPRTemplateInstructions
// ---------------------------------------------------------------------------

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

import * as fs from 'fs';
const mockExistsSync = vi.mocked(fs.existsSync);
const mockReadFileSync = vi.mocked(fs.readFileSync);

describe('buildPRTemplateInstructions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('uses agent0 default template when repo has no PR template', () => {
    mockExistsSync.mockReturnValue(false);

    const result = buildPRTemplateInstructions(makeError(), makeConfig());

    // Should contain the full agent0 template
    expect(result).toContain('## Datadog Error');
    expect(result).toContain('## TLDR');
    expect(result).toContain('## Context');
    expect(result).toContain('## Changes');
    expect(result).toContain('## Verification');
    expect(result).toContain('agent0-error-id: fp-abc123');
    expect(result).toContain('use this EXACT template');
  });

  it('prepends Datadog error table + uses repo template when repo has a PR template', () => {
    const repoTemplate = `**What**\n\nDescribe the change\n\n**Why**\n\nExplain the motivation\n\n**Tests**\n\nHow was this tested?`;

    mockExistsSync.mockImplementation((p) => {
      return typeof p === 'string' && p.includes('pull_request_template');
    });
    mockReadFileSync.mockImplementation((p, _opts) => {
      if (typeof p === 'string' && p.includes('pull_request_template')) {
        return repoTemplate;
      }
      throw new Error('not found');
    });

    const result = buildPRTemplateInstructions(makeError(), makeConfig());

    // Must contain the repo template sections
    expect(result).toContain('**What**');
    expect(result).toContain('**Why**');
    expect(result).toContain('**Tests**');

    // Must contain the agent0 tracking comment AND the Datadog error table
    expect(result).toContain('agent0-error-id: fp-abc123');
    expect(result).toContain('## Datadog Error');
    expect(result).toContain('| **Error**');
    expect(result).toContain('| **Service** | live-api |');

    // Must NOT contain the agent0 content sections (TLDR, Context, etc.)
    expect(result).not.toContain('## TLDR');
    expect(result).not.toContain('## Context');
    expect(result).not.toContain('## Changes');
    expect(result).not.toContain('## Verification');

    // Should instruct to use the repo template for the body structure
    expect(result).toContain('Do NOT add any extra sections');
  });

  it('includes full error metadata in the Datadog table for repo template path', () => {
    const repoTemplate = `**What**\n\n**Why**\n\n**Tests**`;
    mockExistsSync.mockImplementation((p) => {
      return typeof p === 'string' && p.includes('pull_request_template');
    });
    mockReadFileSync.mockImplementation((p, _opts) => {
      if (typeof p === 'string' && p.includes('pull_request_template')) {
        return repoTemplate;
      }
      throw new Error('not found');
    });

    const result = buildPRTemplateInstructions(makeError(), makeConfig());

    expect(result).toContain('NilError in UserController.show');
    expect(result).toContain('live-api');
    expect(result).toContain('42 in last 24h');
    expect(result).toContain('fp-abc123');
  });

  it('always includes agent0-error label instruction', () => {
    // Without repo template
    mockExistsSync.mockReturnValue(false);
    const withoutTemplate = buildPRTemplateInstructions(makeError(), makeConfig());
    expect(withoutTemplate).toContain('agent0-error');
    expect(withoutTemplate).toContain('gh pr edit');

    // With repo template
    const repoTemplate = `**What**\n\n**Why**`;
    mockExistsSync.mockImplementation((p) => {
      return typeof p === 'string' && p.includes('pull_request_template');
    });
    mockReadFileSync.mockImplementation((p, _opts) => {
      if (typeof p === 'string' && p.includes('pull_request_template')) {
        return repoTemplate;
      }
      throw new Error('not found');
    });
    const withTemplate = buildPRTemplateInstructions(makeError(), makeConfig());
    expect(withTemplate).toContain('agent0-error');
    expect(withTemplate).toContain('gh pr edit');
  });

  it('escapes pipe characters in error title for markdown safety', () => {
    mockExistsSync.mockReturnValue(false);
    const error = makeError({ title: 'Error | with | pipes' });
    const result = buildPRTemplateInstructions(error, makeConfig());
    expect(result).toContain('Error \\| with \\| pipes');
  });
});

// ---------------------------------------------------------------------------
// loadLearnings
// ---------------------------------------------------------------------------

describe('loadLearnings', () => {
  it('loads learnings from sample file', () => {
    const learnings = loadLearnings(FIXTURES_DIR);
    // Fixtures dir doesn't have .agent0-fixer-learnings.md at top level
    expect(learnings).toBeNull();
  });

  it('returns null for missing learnings file', () => {
    const learnings = loadLearnings('/nonexistent/path');
    expect(learnings).toBeNull();
  });
});
