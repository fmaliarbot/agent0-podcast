import { describe, it, expect } from 'vitest';
import { extractPrUrl, extractAllPrUrls, parsePrUrl } from '../utils/pr-extractor';

describe('extractPrUrl', () => {
  describe('PR: prefix pattern', () => {
    it('extracts URL with "PR:" prefix', () => {
      const output = 'Changes complete. PR: https://github.com/fanatics-live/live-api/pull/123';
      expect(extractPrUrl(output)).toBe('https://github.com/fanatics-live/live-api/pull/123');
    });

    it('extracts URL with "PR:" prefix and extra spacing', () => {
      const output = 'PR:   https://github.com/org/repo/pull/456';
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/456');
    });

    it('is case insensitive for PR prefix', () => {
      const output = 'pr: https://github.com/org/repo/pull/789';
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/789');
    });

    it('extracts URL with "Pull Request:" prefix', () => {
      const output = 'Pull Request: https://github.com/org/repo/pull/101';
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/101');
    });
  });

  describe('Created PR pattern', () => {
    it('extracts URL with "Created PR at" prefix', () => {
      const output = 'Created PR at https://github.com/org/repo/pull/200';
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/200');
    });

    it('extracts URL with "Created pull request" prefix', () => {
      const output = 'Created pull request https://github.com/org/repo/pull/201';
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/201');
    });

    it('is case insensitive for Created prefix', () => {
      const output = 'created pr https://github.com/org/repo/pull/202';
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/202');
    });
  });

  describe('raw URL pattern', () => {
    it('extracts standalone GitHub PR URL', () => {
      const output = `
Done with changes.
https://github.com/org/repo/pull/300
Finished.`;
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/300');
    });

    it('extracts URL from middle of text', () => {
      const output = 'Check out https://github.com/org/repo/pull/301 for the changes';
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/301');
    });
  });

  describe('Bitbucket PR URLs', () => {
    it('extracts Bitbucket PR URL with "PR:" prefix', () => {
      const output = 'PR: https://bitbucket.org/fanaticslive/pwcc/pull-requests/42';
      expect(extractPrUrl(output)).toBe('https://bitbucket.org/fanaticslive/pwcc/pull-requests/42');
    });

    it('extracts Bitbucket PR URL with "Pull Request:" prefix', () => {
      const output = 'Pull Request: https://bitbucket.org/workspace/repo/pull-requests/99';
      expect(extractPrUrl(output)).toBe('https://bitbucket.org/workspace/repo/pull-requests/99');
    });

    it('extracts Bitbucket PR URL with "Created PR" prefix', () => {
      const output = 'Created PR at https://bitbucket.org/fanaticslive/pwcc/pull-requests/55';
      expect(extractPrUrl(output)).toBe('https://bitbucket.org/fanaticslive/pwcc/pull-requests/55');
    });

    it('extracts standalone Bitbucket PR URL', () => {
      const output = `Done.\nhttps://bitbucket.org/fanaticslive/pwcc/pull-requests/10\nFinished.`;
      expect(extractPrUrl(output)).toBe('https://bitbucket.org/fanaticslive/pwcc/pull-requests/10');
    });

    it('prefers GitHub PR over Bitbucket when both present', () => {
      const output = `
Plan: https://github.com/fanatics-live/plans/pull/50
Implementation: https://bitbucket.org/fanaticslive/pwcc/pull-requests/42
`;
      expect(extractPrUrl(output)).toBe('https://bitbucket.org/fanaticslive/pwcc/pull-requests/42');
    });
  });

  describe('error cases', () => {
    it('returns undefined when no PR URL found', () => {
      const output = 'No PR was created. Changes are local only.';
      expect(extractPrUrl(output)).toBeUndefined();
    });

    it('returns undefined for empty string', () => {
      expect(extractPrUrl('')).toBeUndefined();
    });

    it('returns undefined for non-GitHub/Bitbucket URLs', () => {
      const output = 'PR: https://gitlab.com/org/repo/merge_requests/123';
      expect(extractPrUrl(output)).toBeUndefined();
    });

    it('returns undefined for malformed GitHub URLs', () => {
      const output = 'PR: https://github.com/org/repo/issues/123';
      expect(extractPrUrl(output)).toBeUndefined();
    });
  });

  describe('plans repo exclusion', () => {
    it('excludes plans repo URLs', () => {
      const output = 'Created PR: https://github.com/fanatics-live/plans/pull/123';
      expect(extractPrUrl(output)).toBeUndefined();
    });

    it('returns implementation PR when both plans and implementation PRs exist', () => {
      const output = `
Plan PR: https://github.com/fanatics-live/plans/pull/50
Implementation PR: https://github.com/fanatics-live/live-api/pull/123
`;
      expect(extractPrUrl(output)).toBe('https://github.com/fanatics-live/live-api/pull/123');
    });

    it('skips plans PR even when it appears first', () => {
      const output = `
https://github.com/org/plans/pull/1
https://github.com/org/live-api/pull/2
`;
      expect(extractPrUrl(output)).toBe('https://github.com/org/live-api/pull/2');
    });

    it('returns undefined when only plans PR exists', () => {
      const output = 'See https://github.com/my-org/plans/pull/999 for the plan';
      expect(extractPrUrl(output)).toBeUndefined();
    });
  });

  describe('edge cases', () => {
    it('handles URLs with complex org/repo names', () => {
      const output = 'PR: https://github.com/my-org-name/my-repo-name/pull/999';
      expect(extractPrUrl(output)).toBe('https://github.com/my-org-name/my-repo-name/pull/999');
    });

    it('handles large PR numbers', () => {
      const output = 'PR: https://github.com/org/repo/pull/99999';
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/99999');
    });

    it('does not include trailing punctuation', () => {
      const output = 'See PR: https://github.com/org/repo/pull/123.';
      const url = extractPrUrl(output);
      expect(url).toBe('https://github.com/org/repo/pull/123');
    });

    it('handles URL in markdown link', () => {
      const output = 'Created [PR #123](https://github.com/org/repo/pull/123)';
      expect(extractPrUrl(output)).toBe('https://github.com/org/repo/pull/123');
    });
  });
});

describe('extractAllPrUrls', () => {
  it('extracts multiple PR URLs', () => {
    const output = `
Created PRs:
- https://github.com/org/live-api/pull/100
- https://github.com/org/live-web/pull/101
`;
    const urls = extractAllPrUrls(output);
    expect(urls).toHaveLength(2);
    expect(urls).toContain('https://github.com/org/live-api/pull/100');
    expect(urls).toContain('https://github.com/org/live-web/pull/101');
  });

  it('extracts mix of GitHub and Bitbucket URLs', () => {
    const output = `
Created PRs:
- https://github.com/org/live-api/pull/100
- https://bitbucket.org/fanaticslive/pwcc/pull-requests/42
`;
    const urls = extractAllPrUrls(output);
    expect(urls).toHaveLength(2);
    expect(urls).toContain('https://github.com/org/live-api/pull/100');
    expect(urls).toContain('https://bitbucket.org/fanaticslive/pwcc/pull-requests/42');
  });

  it('deduplicates repeated URLs', () => {
    const output = `
PR: https://github.com/org/repo/pull/123
See also: https://github.com/org/repo/pull/123
`;
    const urls = extractAllPrUrls(output);
    expect(urls).toHaveLength(1);
  });

  it('returns empty array when no URLs found', () => {
    const output = 'No PRs created.';
    expect(extractAllPrUrls(output)).toEqual([]);
  });

  it('excludes plans repo URLs', () => {
    const output = `
- https://github.com/org/plans/pull/50
- https://github.com/org/live-api/pull/100
- https://github.com/org/live-web/pull/101
`;
    const urls = extractAllPrUrls(output);
    expect(urls).toHaveLength(2);
    expect(urls).not.toContain('https://github.com/org/plans/pull/50');
    expect(urls).toContain('https://github.com/org/live-api/pull/100');
    expect(urls).toContain('https://github.com/org/live-web/pull/101');
  });
});

describe('parsePrUrl', () => {
  it('parses valid GitHub PR URL', () => {
    const result = parsePrUrl('https://github.com/fanatics-live/live-api/pull/123');
    expect(result).toEqual({
      org: 'fanatics-live',
      repo: 'live-api',
      number: 123,
    });
  });

  it('parses valid Bitbucket PR URL', () => {
    const result = parsePrUrl('https://bitbucket.org/fanaticslive/pwcc/pull-requests/42');
    expect(result).toEqual({
      org: 'fanaticslive',
      repo: 'pwcc',
      number: 42,
    });
  });

  it('handles numeric org/repo names', () => {
    const result = parsePrUrl('https://github.com/org123/repo456/pull/789');
    expect(result).toEqual({
      org: 'org123',
      repo: 'repo456',
      number: 789,
    });
  });

  it('returns null for invalid URL', () => {
    expect(parsePrUrl('https://github.com/org/repo')).toBeNull();
    expect(parsePrUrl('https://gitlab.com/org/repo/pull/123')).toBeNull();
    expect(parsePrUrl('not a url')).toBeNull();
  });
});
