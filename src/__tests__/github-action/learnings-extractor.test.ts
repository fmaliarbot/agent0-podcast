import { describe, it, expect } from 'vitest';
import { isActionable } from '../../github-action/learnings-extractor';

// ---------------------------------------------------------------------------
// Types matching the module's internal types
// ---------------------------------------------------------------------------

interface GHReviewComment {
  id: number;
  user: { login: string };
  body: string;
  path?: string;
  line?: number | null;
  created_at: string;
  diff_hunk?: string;
}

interface GHCommit {
  sha: string;
  commit: { author: { date: string }; message: string };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeComment(overrides: Partial<GHReviewComment> = {}): GHReviewComment {
  return {
    id: 1,
    user: { login: 'human-reviewer' },
    body: 'You should handle the error case here for nil values.',
    path: 'lib/zero/accounts.ex',
    line: 42,
    created_at: '2026-02-10T10:00:00Z',
    ...overrides,
  };
}

function makeCommit(date: string = '2026-02-10T12:00:00Z'): GHCommit {
  return {
    sha: 'abc123',
    commit: { author: { date }, message: 'fix: handle nil case' },
  };
}

// ---------------------------------------------------------------------------
// isActionable
// ---------------------------------------------------------------------------

describe('isActionable', () => {
  it('filters out github-actions[bot] comments', () => {
    const comment = makeComment({ user: { login: 'github-actions[bot]' } });
    expect(isActionable(comment, [makeCommit()])).toBe(false);
  });

  it('filters out dependabot[bot] comments', () => {
    const comment = makeComment({ user: { login: 'dependabot[bot]' } });
    expect(isActionable(comment, [makeCommit()])).toBe(false);
  });

  it('filters out renovate[bot] comments', () => {
    const comment = makeComment({ user: { login: 'renovate[bot]' } });
    expect(isActionable(comment, [makeCommit()])).toBe(false);
  });

  it('filters out greptile[bot] comments', () => {
    const comment = makeComment({ user: { login: 'greptile[bot]' } });
    expect(isActionable(comment, [makeCommit()])).toBe(false);
  });

  it('filters out bare "LGTM" approvals', () => {
    const comment = makeComment({ body: 'LGTM' });
    expect(isActionable(comment, [makeCommit()])).toBe(false);
  });

  it('filters out "Approved" approvals', () => {
    const comment = makeComment({ body: 'Approved' });
    expect(isActionable(comment, [makeCommit()])).toBe(false);
  });

  it('filters out "looks good" approvals', () => {
    const comment = makeComment({ body: 'looks good' });
    expect(isActionable(comment, [makeCommit()])).toBe(false);
  });

  it('filters out emoji-only approvals', () => {
    expect(isActionable(makeComment({ body: '👍' }), [makeCommit()])).toBe(false);
    expect(isActionable(makeComment({ body: '✅' }), [makeCommit()])).toBe(false);
    expect(isActionable(makeComment({ body: '🚀' }), [makeCommit()])).toBe(false);
  });

  it('filters out very short comments', () => {
    const comment = makeComment({ body: 'ok' });
    expect(isActionable(comment, [makeCommit()])).toBe(false);
  });

  it('keeps comments followed by a commit', () => {
    const comment = makeComment({ created_at: '2026-02-10T10:00:00Z' });
    const commit = makeCommit('2026-02-10T12:00:00Z'); // 2 hours later
    expect(isActionable(comment, [commit])).toBe(true);
  });

  it('filters out comments with no follow-up commits', () => {
    const comment = makeComment({ created_at: '2026-02-10T14:00:00Z' });
    const commit = makeCommit('2026-02-10T10:00:00Z'); // commit BEFORE comment
    expect(isActionable(comment, [commit])).toBe(false);
  });

  it('filters out comments when no commits exist', () => {
    const comment = makeComment();
    expect(isActionable(comment, [])).toBe(false);
  });

  it('handles PR with all bot comments', () => {
    const comments = [
      makeComment({ user: { login: 'github-actions[bot]' } }),
      makeComment({ user: { login: 'dependabot[bot]' } }),
    ];
    const results = comments.map((c) => isActionable(c, [makeCommit()]));
    expect(results.every((r) => r === false)).toBe(true);
  });
});
