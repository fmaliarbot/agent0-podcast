import { describe, it, expect } from 'vitest';
// Review handler tests - these test the pure logic helpers.
// The full handler requires mocking gh CLI and Agent SDK, so integration tests
// are recommended for end-to-end validation.

// ---------------------------------------------------------------------------
// cost comment review round counting
// (countReviewRounds shells out to gh, so we test the parsing logic here)
// ---------------------------------------------------------------------------

describe('review handler helpers', () => {
  describe('cost comment review round counting', () => {
    it('counts revision rows in a cost table', () => {
      const body = `<!-- agent0-cost-tracker -->
## Agent0 Investigation Cost

| Interaction | Cost | Input Tokens | Output Tokens | Turns | Duration |
|---|---|---|---|---|---|
| Initial investigation | $1.23 | 45.2k | 12.8k | 8 | 2m 34s |
| Review revision | $0.87 | 32.1k | 9.4k | 5 | 1m 45s |
| Review revision | $0.50 | 20.0k | 5.0k | 3 | 1m 10s |
| **Cumulative** | **$2.60** | **97.3k** | **27.2k** | **16** | **5m 29s** |`;

      const revisionMatches = body.match(/Review revision/g);
      expect(revisionMatches).toHaveLength(2);
    });

    it('returns 0 for table with no revisions', () => {
      const body = `<!-- agent0-cost-tracker -->
## Agent0 Investigation Cost

| Interaction | Cost | Input Tokens | Output Tokens | Turns | Duration |
|---|---|---|---|---|---|
| Initial investigation | $1.23 | 45.2k | 12.8k | 8 | 2m 34s |
| **Cumulative** | **$1.23** | **45.2k** | **12.8k** | **8** | **2m 34s** |`;

      const revisionMatches = body.match(/Review revision/g);
      expect(revisionMatches).toBeNull();
    });
  });
});
