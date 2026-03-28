import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock child_process — vi.mock is hoisted, so normal imports below see the mock
const mockExecFileSync = vi.fn();
vi.mock('child_process', () => ({
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

import {
  extractPrUrl,
  detectInvestigationFindings,
  detectCodeChangeSignals,
  detectToolErrors,
  sanitizeTicketId,
  verifyPRCreated,
  verifyBranchCreated,
  attemptPRCreation,
  validateInvestigationCompleteness,
} from '../../github-action/investigator';
import { ActionConfig } from '../../github-action/types';

// ---------------------------------------------------------------------------
// extractPrUrl
// ---------------------------------------------------------------------------

describe('extractPrUrl', () => {
  it('extracts PR URL with "PR:" prefix', () => {
    const output = 'Some text\nPR: https://github.com/fanatics-live/live-api/pull/123\nMore text';
    const result = extractPrUrl(output);
    expect(result).toEqual({ url: 'https://github.com/fanatics-live/live-api/pull/123', number: 123 });
  });

  it('extracts PR URL without prefix (fallback)', () => {
    const output = 'Created https://github.com/fanatics-live/live-api/pull/456 successfully';
    const result = extractPrUrl(output);
    expect(result).toEqual({ url: 'https://github.com/fanatics-live/live-api/pull/456', number: 456 });
  });

  it('returns null when no PR URL present', () => {
    const output = 'Investigation complete. No fix needed.';
    expect(extractPrUrl(output)).toBeNull();
  });

  it('returns null for empty output', () => {
    expect(extractPrUrl('')).toBeNull();
  });

  it('handles PR URL in tool result output (gh pr create)', () => {
    const output = `Creating pull request for agent0/rob-4-fix-loyalty-401 into main in fanatics-live/live-api

https://github.com/fanatics-live/live-api/pull/789
`;
    const result = extractPrUrl(output);
    expect(result).toEqual({ url: 'https://github.com/fanatics-live/live-api/pull/789', number: 789 });
  });

  it('prefers PR: prefixed URL over bare URL', () => {
    const output = `See https://github.com/org/repo/pull/1
PR: https://github.com/org/repo/pull/2`;
    const result = extractPrUrl(output);
    expect(result).toEqual({ url: 'https://github.com/org/repo/pull/2', number: 2 });
  });
});

// ---------------------------------------------------------------------------
// detectInvestigationFindings
// ---------------------------------------------------------------------------

describe('detectInvestigationFindings', () => {
  it('detects exact heading: ## INVESTIGATION FINDINGS', () => {
    expect(detectInvestigationFindings('## INVESTIGATION FINDINGS\nSome findings here')).toBe(true);
  });

  it('detects mixed case heading: ## Investigation Findings', () => {
    expect(detectInvestigationFindings('## Investigation Findings\nDetails...')).toBe(true);
  });

  it('detects ## Why This Needs Human Attention', () => {
    expect(detectInvestigationFindings('## Why This Needs Human Attention\nBecause...')).toBe(true);
  });

  it('detects INVESTIGATION FINDINGS without ##', () => {
    expect(detectInvestigationFindings('INVESTIGATION FINDINGS\n- Root cause is X')).toBe(true);
  });

  it('detects common variations: ## Findings', () => {
    expect(detectInvestigationFindings('## Findings\nThe error is caused by...')).toBe(true);
  });

  it('detects ## Root Cause Analysis', () => {
    expect(detectInvestigationFindings('## Root Cause Analysis\nThe 401 error...')).toBe(true);
  });

  it('detects ## Root Cause', () => {
    expect(detectInvestigationFindings('## Root Cause\nThe token is expired...')).toBe(true);
  });

  it('detects bail signals in substantial output', () => {
    const output = `
      This error occurs when the loyalty API returns a 401 Unauthorized response.
      After investigating the codebase, this issue cannot be fixed in the application code
      because it requires human attention to update the API credentials.
      The root cause needs manual intervention from the platform team.
      ${'x'.repeat(500)}
    `;
    expect(detectInvestigationFindings(output)).toBe(true);
  });

  it('does not false-positive on short output with one bail signal', () => {
    const output = 'This cannot be fixed easily.';
    expect(detectInvestigationFindings(output)).toBe(false);
  });

  it('returns false for output with PR URL (not findings)', () => {
    const output = 'Created PR: https://github.com/org/repo/pull/42\nFix applied.';
    expect(detectInvestigationFindings(output)).toBe(false);
  });

  it('returns false for empty output', () => {
    expect(detectInvestigationFindings('')).toBe(false);
  });

  it('detects agent0 error marker without github URL as findings', () => {
    const output = '<!-- agent0-error-id: abc123 -->\n## Investigation\nDetails here';
    expect(detectInvestigationFindings(output)).toBe(true);
  });

  it('does not treat agent0 error marker with github URL as findings', () => {
    // This is a PR body, not bail findings
    const output = '<!-- agent0-error-id: abc123 -->\nPR body with https://github.com/org/repo/pull/1';
    expect(detectInvestigationFindings(output)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// detectCodeChangeSignals
// ---------------------------------------------------------------------------

describe('detectCodeChangeSignals', () => {
  it('detects "Fix Completed" heading', () => {
    expect(detectCodeChangeSignals('## Fix Completed ✅\nSome details')).toBe(true);
  });

  it('detects "Fix Applied" heading', () => {
    expect(detectCodeChangeSignals('## Fix Applied\nChanged the code')).toBe(true);
  });

  it('detects **Branch**: pattern', () => {
    expect(detectCodeChangeSignals('**Branch**: `agent0/rob-5-fix-stream`')).toBe(true);
  });

  it('detects **Commit**: pattern', () => {
    expect(detectCodeChangeSignals('**Commit**: `a40eabfaa`')).toBe(true);
  });

  it('detects "Code pushed to remote"', () => {
    expect(detectCodeChangeSignals('✅ Code pushed to remote branch')).toBe(true);
  });

  it('detects "git push" in output', () => {
    expect(detectCodeChangeSignals('Running: git push origin agent0/rob-5')).toBe(true);
  });

  it('returns false for plain investigation findings', () => {
    expect(detectCodeChangeSignals('## Root Cause\nThe token is expired and needs human attention')).toBe(false);
  });

  it('returns false for empty output', () => {
    expect(detectCodeChangeSignals('')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// detectInvestigationFindings — code-change-signal suppression
// ---------------------------------------------------------------------------

describe('detectInvestigationFindings with code change signals', () => {
  it('returns false when "## Root Cause" appears in a fix summary with positive signals', () => {
    // This is the exact scenario from the GHA run — Claude found root cause,
    // made a fix, pushed a branch, but couldn't create a PR
    const output = `## Root Cause

The ban_user/1 function was calling Stream's API with user_id: "zerocool_system",
which doesn't exist.

## Fix Applied

**Branch**: agent0/rob-5-fix-stream-ban-user-id-mismatch
**Commit**: a40eabfaa

Changed user_id to "zerocool_break_creation" to match shadow_ban_user/1.

✅ Code pushed to remote branch`;

    expect(detectInvestigationFindings(output)).toBe(false);
  });

  it('returns false when bail signals appear alongside code change signals', () => {
    const output = `
      The error requires manual intervention to fix the API credentials.
      This needs human attention to update the keys.
      ## Fix Completed ✅
      But we fixed the retry logic as a workaround.
      git push origin agent0/rob-5
      ${'x'.repeat(500)}
    `;
    expect(detectInvestigationFindings(output)).toBe(false);
  });

  it('still detects findings when no code change signals present', () => {
    const output = '## Root Cause\nThe API key is expired and cannot be fixed in code.';
    expect(detectInvestigationFindings(output)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// sanitizeTicketId
// ---------------------------------------------------------------------------

describe('sanitizeTicketId', () => {
  it('accepts valid ticket IDs', () => {
    expect(sanitizeTicketId('ROB-4')).toBe('ROB-4');
    expect(sanitizeTicketId('PROJ-123')).toBe('PROJ-123');
    expect(sanitizeTicketId('abc-def-999')).toBe('abc-def-999');
  });

  it('rejects ticket IDs with shell metacharacters', () => {
    expect(() => sanitizeTicketId('ROB-4; rm -rf /')).toThrow('Invalid ticket ID format');
    expect(() => sanitizeTicketId('ROB-4$(whoami)')).toThrow('Invalid ticket ID format');
    expect(() => sanitizeTicketId('ROB-4`id`')).toThrow('Invalid ticket ID format');
    expect(() => sanitizeTicketId('ROB-4 | cat /etc/passwd')).toThrow('Invalid ticket ID format');
    expect(() => sanitizeTicketId("ROB-4'&&echo")).toThrow('Invalid ticket ID format');
  });

  it('rejects empty string', () => {
    expect(() => sanitizeTicketId('')).toThrow('Invalid ticket ID format');
  });
});

// ---------------------------------------------------------------------------
// Shared mock config for verification tests
// ---------------------------------------------------------------------------

const mockConfig: ActionConfig = {
  runMode: 'cron',
  datadogService: 'live-api',
  datadogSources: ['error_tracking'],
  datadogTags: [],
  datadogApiKey: 'test',
  datadogAppKey: 'test',
  datadogSite: 'datadoghq.com',
  anthropicApiKey: 'test',
  githubToken: 'test-token',
  githubRepo: 'fanatics-live/live-api',
  repoPath: '/tmp/test-repo',
  claudeModel: 'opus',
  maxErrors: 1,
  maxBudgetPerError: 5,
  maxBudgetPerRun: 10,
  maxReviewRounds: 2,
  timeWindowHours: 24,
  debug: false,
  linearApiKey: 'test',
  linearTeamKey: 'ROB',
};

// ---------------------------------------------------------------------------
// verifyPRCreated
// ---------------------------------------------------------------------------

describe('verifyPRCreated', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  it('returns PR when gh pr list finds a matching PR', () => {
    mockExecFileSync.mockReturnValueOnce(JSON.stringify([
      {
        number: 42,
        url: 'https://github.com/fanatics-live/live-api/pull/42',
        headRefName: 'agent0/rob-4-fix-loyalty-401',
        state: 'open',
      },
    ]));

    const result = verifyPRCreated('ROB-4', mockConfig);
    expect(result).toEqual({
      number: 42,
      url: 'https://github.com/fanatics-live/live-api/pull/42',
      headRefName: 'agent0/rob-4-fix-loyalty-401',
      state: 'open',
    });
  });

  it('returns null when no PRs found (empty array)', () => {
    mockExecFileSync.mockReturnValueOnce('[]');
    // Fallback also returns empty
    mockExecFileSync.mockReturnValueOnce('[]');

    const result = verifyPRCreated('ROB-4', mockConfig);
    expect(result).toBeNull();
  });

  it('returns null and warns on gh CLI error', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockExecFileSync.mockImplementation(() => {
      throw new Error('gh: not found');
    });

    const result = verifyPRCreated('ROB-4', mockConfig);
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[Investigator] GitHub PR verification failed:'),
      expect.any(String),
    );

    warnSpy.mockRestore();
  });

  it('filters PRs to those matching the ticket prefix', () => {
    mockExecFileSync.mockReturnValueOnce(JSON.stringify([
      {
        number: 100,
        url: 'https://github.com/fanatics-live/live-api/pull/100',
        headRefName: 'agent0/rob-99-unrelated-branch',
        state: 'open',
      },
      {
        number: 42,
        url: 'https://github.com/fanatics-live/live-api/pull/42',
        headRefName: 'agent0/rob-4-fix-loyalty-401',
        state: 'open',
      },
    ]));

    const result = verifyPRCreated('ROB-4', mockConfig);
    expect(result?.number).toBe(42);
  });

  it('falls back to --head query when search returns empty', () => {
    mockExecFileSync.mockReturnValueOnce('[]'); // First attempt: search returns empty
    mockExecFileSync.mockReturnValueOnce(JSON.stringify([
      {
        number: 42,
        url: 'https://github.com/fanatics-live/live-api/pull/42',
        headRefName: 'agent0/rob-4-fix-loyalty-401',
        state: 'open',
      },
    ])); // Fallback: --head finds it

    const result = verifyPRCreated('ROB-4', mockConfig);
    expect(result?.number).toBe(42);
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
  });

  it('matches ticket ID case-insensitively', () => {
    mockExecFileSync.mockReturnValueOnce(JSON.stringify([
      {
        number: 42,
        url: 'https://github.com/fanatics-live/live-api/pull/42',
        headRefName: 'agent0/ROB-4-fix-loyalty-401',
        state: 'open',
      },
    ]));

    const result = verifyPRCreated('ROB-4', mockConfig);
    expect(result?.number).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// verifyBranchCreated
// ---------------------------------------------------------------------------

describe('verifyBranchCreated', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  it('returns branch name when local branch exists', () => {
    mockExecFileSync.mockReturnValueOnce('  agent0/rob-4-fix-loyalty-401\n');

    const result = verifyBranchCreated('ROB-4', mockConfig);
    expect(result).toBe('agent0/rob-4-fix-loyalty-401');
  });

  it('returns null when no matching branch (local or remote)', () => {
    mockExecFileSync.mockReturnValueOnce(''); // local
    mockExecFileSync.mockReturnValueOnce(''); // remote

    const result = verifyBranchCreated('ROB-4', mockConfig);
    expect(result).toBeNull();
  });

  it('returns null on git error', () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error('not a git repo');
    });

    const result = verifyBranchCreated('ROB-4', mockConfig);
    expect(result).toBeNull();
  });

  it('strips leading asterisk from current branch indicator', () => {
    mockExecFileSync.mockReturnValueOnce('* agent0/rob-4-fix-loyalty-401\n');

    const result = verifyBranchCreated('ROB-4', mockConfig);
    expect(result).toBe('agent0/rob-4-fix-loyalty-401');
  });

  it('falls back to remote branches when no local branch found', () => {
    mockExecFileSync.mockReturnValueOnce(''); // local: empty
    mockExecFileSync.mockReturnValueOnce('  origin/agent0/rob-5-fix-stream-ban\n'); // remote: found

    const result = verifyBranchCreated('ROB-5', mockConfig);
    expect(result).toBe('agent0/rob-5-fix-stream-ban');
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
  });

  it('prefers local branch over remote', () => {
    mockExecFileSync.mockReturnValueOnce('  agent0/rob-4-fix-local\n'); // local: found

    const result = verifyBranchCreated('ROB-4', mockConfig);
    expect(result).toBe('agent0/rob-4-fix-local');
    // Should not have called remote check
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// attemptPRCreation
// ---------------------------------------------------------------------------

describe('attemptPRCreation', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  it('creates PR and returns number + URL on success', () => {
    mockExecFileSync.mockReturnValueOnce(
      'https://github.com/fanatics-live/live-api/pull/99\n',
    );

    const result = attemptPRCreation(
      'agent0/rob-5-fix-stream',
      'POST /moderation/ban -> 400',
      'ROB-5',
      'some output',
      mockConfig,
    );

    expect(result).toEqual({
      number: 99,
      url: 'https://github.com/fanatics-live/live-api/pull/99',
    });
  });

  it('returns null when gh pr create fails', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockExecFileSync.mockImplementation(() => {
      throw new Error('Resource not accessible by personal access token');
    });

    const result = attemptPRCreation(
      'agent0/rob-5-fix-stream',
      'POST /moderation/ban -> 400',
      'ROB-5',
      'some output',
      mockConfig,
    );

    expect(result).toBeNull();
    warnSpy.mockRestore();
  });

  it('returns null when output cannot be parsed for PR URL', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockExecFileSync.mockReturnValueOnce('some unexpected output\n');

    const result = attemptPRCreation(
      'agent0/rob-5-fix-stream',
      'POST /moderation/ban -> 400',
      'ROB-5',
      'some output',
      mockConfig,
    );

    expect(result).toBeNull();
    warnSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// detectToolErrors
// ---------------------------------------------------------------------------

describe('detectToolErrors', () => {
  it('detects GraphQL permission errors', () => {
    const output = 'GraphQL: Resource not accessible by personal access token (repository.pullRequests)';
    const errors = detectToolErrors(output);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes('GraphQL'))).toBe(true);
  });

  it('detects gh CLI errors', () => {
    const output = 'gh: Could not resolve to a Repository with the name "org/repo"';
    const errors = detectToolErrors(output);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes('gh CLI'))).toBe(true);
  });

  it('detects git fatal errors', () => {
    const output = 'fatal: could not read Username for "https://github.com": terminal prompts disabled';
    const errors = detectToolErrors(output);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes('git fatal'))).toBe(true);
  });

  it('detects token permission errors', () => {
    const output = 'Resource not accessible by personal access token';
    const errors = detectToolErrors(output);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes('Token permission'))).toBe(true);
  });

  it('detects HTTP errors', () => {
    const output = 'HTTP 403: Forbidden (https://api.github.com/repos/org/repo/pulls)';
    const errors = detectToolErrors(output);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.includes('HTTP error'))).toBe(true);
  });

  it('returns empty array for clean tool output', () => {
    const output = 'Successfully created branch agent0/rob-5-fix-stream\nEverything up to date';
    expect(detectToolErrors(output)).toEqual([]);
  });

  it('detects multiple errors in one output', () => {
    const output = `GraphQL: Resource not accessible by personal access token
fatal: could not push to remote`;
    const errors = detectToolErrors(output);
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// validateInvestigationCompleteness
// ---------------------------------------------------------------------------

describe('validateInvestigationCompleteness', () => {
  const COMPLETE_OUTPUT = [
    'CRASH SITE: lib/foo.ex:42 — handle_event/3',
    'CRASH INPUT: _unused_ prefixed keys from LiveView',
    'WHY-1: the crash happens because String.to_integer receives "_unused_1"',
    'WHY-2: that state exists because LiveView adds _unused_ keys for change tracking',
    'WHY-3: the component manually constructs form inputs instead of using inputs_for',
    'COMPARISON: edit_listing.ex handles this by using inputs_for. create_listing.ex handles this by using to_form with changesets.',
    'CANONICAL PATTERN: sibling components use changeset-backed forms with inputs_for',
    'FRAMEWORK: LiveView expects components to use inputs_for for nested form fields',
    'CODE DEVIATION: custom_template.ex manually names inputs as spots[1] instead of using inputs_for',
    'FIX BELONGS IN: lib/zero_web/live/.../custom_template.ex:template — refactor to use inputs_for',
    'NOT AT CRASH SITE BECAUSE: filtering keys at the crash site treats the symptom, not the cause',
    'ROOT CAUSE: component uses manual form construction instead of Phoenix form bindings',
  ].join('\n');

  it('returns complete and coherent when all markers are present and analysis is consistent', () => {
    const result = validateInvestigationCompleteness(COMPLETE_OUTPUT);
    expect(result.complete).toBe(true);
    expect(result.coherent).toBe(true);
    expect(result.coherenceWarnings).toHaveLength(0);
    expect(result.missingMarkers).toHaveLength(0);
    expect(result.structuralWarnings).toHaveLength(0);
    expect(result.presentMarkers).toContain('WHY-1:');
    expect(result.presentMarkers).toContain('COMPARISON:');
    expect(result.presentMarkers).toContain('CANONICAL PATTERN:');
    expect(result.presentMarkers).toContain('FIX BELONGS IN:');
    expect(result.presentMarkers).toContain('ROOT CAUSE:');
  });

  it('detects missing critical markers when steps are skipped', () => {
    // Only has CRASH SITE and ROOT CAUSE — skipped steps 3-4
    const incompleteOutput = [
      'CRASH SITE: lib/foo.ex:42 — handle_event/3',
      'CRASH INPUT: bad input',
      'ROOT CAUSE: something went wrong',
    ].join('\n');

    const result = validateInvestigationCompleteness(incompleteOutput);
    expect(result.complete).toBe(false);
    // WHY-1, COMPARISON, CANONICAL PATTERN are critical and missing
    expect(result.missingMarkers.some((m) => m.marker === 'WHY-1:')).toBe(true);
    expect(result.missingMarkers.some((m) => m.marker === 'COMPARISON:')).toBe(true);
    expect(result.missingMarkers.some((m) => m.marker === 'CANONICAL PATTERN:')).toBe(true);
    // FIX BELONGS IN is structural, so not in missingMarkers
    expect(result.missingMarkers.some((m) => m.marker === 'FIX BELONGS IN:')).toBe(false);
    expect(result.presentMarkers).toContain('ROOT CAUSE:');
    // Structural warning for FIX BELONGS IN
    expect(result.structuralWarnings.length).toBe(1);
  });

  it('accepts markdown bold variants of markers', () => {
    const boldOutput = [
      '**WHY-1:** the crash happens because ...',
      '**COMPARISON:** file1 does X. file2 does Y.',
      '**CANONICAL PATTERN:** the codebase uses inputs_for',
      '**FIX BELONGS IN:** lib/foo.ex — refactor',
      '**ROOT CAUSE:** manual form construction',
    ].join('\n');

    const result = validateInvestigationCompleteness(boldOutput);
    expect(result.complete).toBe(true);
    expect(result.missingMarkers).toHaveLength(0);
  });

  it('returns all critical missing when output is empty', () => {
    const result = validateInvestigationCompleteness('');
    expect(result.complete).toBe(false);
    // 4 critical markers missing
    expect(result.missingMarkers).toHaveLength(4);
    // 1 structural marker missing (as warning)
    expect(result.structuralWarnings).toHaveLength(1);
  });

  it('handles partial completion of critical markers', () => {
    const partialOutput = [
      'WHY-1: the crash happens because ...',
      'ROOT CAUSE: something is wrong',
    ].join('\n');

    const result = validateInvestigationCompleteness(partialOutput);
    expect(result.complete).toBe(false);
    expect(result.presentMarkers).toContain('WHY-1:');
    expect(result.presentMarkers).toContain('ROOT CAUSE:');
    // COMPARISON and CANONICAL PATTERN are critical and missing
    expect(result.missingMarkers.some((m) => m.marker === 'COMPARISON:')).toBe(true);
    expect(result.missingMarkers.some((m) => m.marker === 'CANONICAL PATTERN:')).toBe(true);
    // FIX BELONGS IN is structural — shows up as warning, not in missingMarkers
    expect(result.missingMarkers.some((m) => m.marker === 'FIX BELONGS IN:')).toBe(false);
    expect(result.structuralWarnings.length).toBe(1);
  });

  it('accepts investigation when all critical markers present but structural FIX BELONGS IN is missing', () => {
    // This matches the PR #12395 scenario: agent did correct analysis and fix
    // but skipped the FIX BELONGS IN formality
    const correctButMissingStructural = [
      'WHY-1: the crash happens because String.to_integer receives "_unused_1"',
      'WHY-2: LiveView adds _unused_ keys for change tracking',
      '**COMPARISON**: edit_listing.ex uses inputs_for. create_listing.ex uses to_form with changesets.',
      '**CANONICAL PATTERN**: Ecto changeset-backed forms with inputs_for',
      '**FRAMEWORK**: LiveView expects inputs_for with changeset-backed forms',
      '**ROOT CAUSE**: component manually constructs form inputs instead of canonical inputs_for pattern',
    ].join('\n');

    const result = validateInvestigationCompleteness(correctButMissingStructural);
    expect(result.complete).toBe(true);
    expect(result.coherent).toBe(true);
    expect(result.missingMarkers).toHaveLength(0);
    // FIX BELONGS IN produces a structural warning, not rejection
    expect(result.structuralWarnings.length).toBe(1);
    expect(result.structuralWarnings[0]).toContain('FIX BELONGS IN:');
  });

  // Coherence checks

  it('flags incoherence when agent affirms crash site IS the correct location', () => {
    const gamedOutput = [
      'WHY-1: the crash happens because String.to_integer receives "_unused_1"',
      'COMPARISON: edit_listing.ex handles this by using inputs_for.',
      'CANONICAL PATTERN: sibling components use changeset-backed forms',
      'FIX BELONGS IN: lib/custom_template.ex:handle_event — filter _unused_ keys',
      'NOT AT CRASH SITE BECAUSE: The crash site IS the correct fix location in this case',
      'ROOT CAUSE: LiveView adds _unused_ keys that are not filtered',
    ].join('\n');

    const result = validateInvestigationCompleteness(gamedOutput);
    expect(result.complete).toBe(true);
    expect(result.coherent).toBe(false);
    expect(result.coherenceWarnings.length).toBeGreaterThanOrEqual(1);
    expect(result.coherenceWarnings[0]).toContain('crash site');
  });

  it('flags incoherence when agent identifies canonical pattern but dismisses as out of scope', () => {
    const scopeEvadedOutput = [
      'WHY-1: the crash happens because ...',
      'COMPARISON: edit_listing.ex uses inputs_for.',
      'CANONICAL PATTERN: sibling components use changeset-backed forms',
      'FIX BELONGS IN: lib/custom_template.ex:handle_event — filter keys',
      'NOT AT CRASH SITE BECAUSE: the handlers need to sanitize input',
      'ROOT CAUSE: manual form construction',
      'The alternative (refactoring to use changesets with inputs_for) would be a larger change beyond the scope of an automated fix.',
    ].join('\n');

    const result = validateInvestigationCompleteness(scopeEvadedOutput);
    expect(result.complete).toBe(true);
    expect(result.coherent).toBe(false);
    expect(result.coherenceWarnings.some((w) => w.includes('CANONICAL PATTERN'))).toBe(true);
  });

  it('passes coherence when investigation is genuinely consistent', () => {
    const result = validateInvestigationCompleteness(COMPLETE_OUTPUT);
    expect(result.coherent).toBe(true);
    expect(result.coherenceWarnings).toHaveLength(0);
  });

  it('flags both incoherence types when both are present', () => {
    const doublyGamedOutput = [
      'WHY-1: the crash happens because ...',
      'COMPARISON: sibling uses inputs_for.',
      'CANONICAL PATTERN: use changeset-backed forms with inputs_for',
      'FIX BELONGS IN: lib/template.ex:handle_event — filter _unused_ keys',
      'NOT AT CRASH SITE BECAUSE: The crash site is the correct fix location here.',
      'ROOT CAUSE: manual form construction',
      'Refactoring to inputs_for would be a larger change beyond the scope of automated fix.',
    ].join('\n');

    const result = validateInvestigationCompleteness(doublyGamedOutput);
    expect(result.complete).toBe(true);
    expect(result.coherent).toBe(false);
    expect(result.coherenceWarnings).toHaveLength(2);
  });
});
