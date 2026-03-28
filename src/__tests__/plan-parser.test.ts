import { describe, it, expect } from 'vitest';
import { parsePlanFromOutput } from '../utils/plan-parser';

describe('parsePlanFromOutput', () => {
  describe('markdown code block parsing', () => {
    it('extracts JSON from markdown code block', () => {
      const output = `
Here's my analysis of the codebase...

\`\`\`json
{
  "title": "Fix auth validation bug",
  "slug": "fix-auth-validation-bug",
  "problem": "Auth validation is failing for certain edge cases",
  "affectedFiles": ["src/auth/validator.ts", "src/auth/middleware.ts"],
  "steps": [
    {"order": 1, "description": "Update validation logic", "repo": "live-api"},
    {"order": 2, "description": "Add unit tests", "repo": "live-api"}
  ],
  "testingPlan": "Run auth test suite and manual verification",
  "repos": ["live-api"]
}
\`\`\`

That's my plan!`;

      const plan = parsePlanFromOutput(output);

      expect(plan).not.toBeNull();
      expect(plan?.title).toBe('Fix auth validation bug');
      expect(plan?.slug).toBe('fix-auth-validation-bug');
      expect(plan?.problem).toBe('Auth validation is failing for certain edge cases');
      expect(plan?.affectedFiles).toHaveLength(2);
      expect(plan?.steps).toHaveLength(2);
      expect(plan?.repos).toContain('live-api');
    });

    it('handles code block with extra whitespace', () => {
      const output = `\`\`\`json

  {
    "title": "Test",
    "repos": ["live-api"]
  }

\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan).not.toBeNull();
      expect(plan?.title).toBe('Test');
    });
  });

  describe('raw JSON parsing', () => {
    it('extracts raw JSON without code block', () => {
      const output = `
Here's the plan:
{"title": "Quick fix", "slug": "quick-fix", "problem": "Bug", "affectedFiles": [], "steps": [], "testingPlan": "Test", "repos": ["live-api"]}
Done.`;

      const plan = parsePlanFromOutput(output);

      expect(plan).not.toBeNull();
      expect(plan?.title).toBe('Quick fix');
    });

    it('handles multiline raw JSON', () => {
      const output = `Analysis complete. Plan:
{
  "title": "Multi-line test",
  "problem": "Testing",
  "affectedFiles": [],
  "steps": [],
  "testingPlan": "Run tests",
  "repos": ["live-web"]
}
End of plan.`;

      const plan = parsePlanFromOutput(output);

      expect(plan).not.toBeNull();
      expect(plan?.title).toBe('Multi-line test');
      expect(plan?.repos).toContain('live-web');
    });
  });

  describe('field defaults and validation', () => {
    it('generates slug from title if not provided', () => {
      const output = `\`\`\`json
{
  "title": "Add User Authentication Feature",
  "repos": ["live-api"]
}
\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan).not.toBeNull();
      expect(plan?.slug).toBe('add-user-authentication-feature');
    });

    it('defaults missing optional fields to empty values', () => {
      const output = `\`\`\`json
{
  "title": "Minimal plan",
  "repos": ["live-api"]
}
\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan).not.toBeNull();
      expect(plan?.problem).toBe('');
      expect(plan?.affectedFiles).toEqual([]);
      expect(plan?.steps).toEqual([]);
      expect(plan?.testingPlan).toBe('');
    });
  });

  describe('error handling', () => {
    it('returns null when no JSON found', () => {
      const output = 'No JSON here, just text about the plan.';

      const plan = parsePlanFromOutput(output);

      expect(plan).toBeNull();
    });

    it('returns null for invalid JSON syntax', () => {
      const output = `\`\`\`json
{
  "title": "Broken JSON,
  "repos": ["live-api"]
}
\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan).toBeNull();
    });

    it('returns null when missing required title field', () => {
      const output = `\`\`\`json
{
  "problem": "Missing title",
  "repos": ["live-api"]
}
\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan).toBeNull();
    });

    it('returns null when missing required repos field', () => {
      const output = `\`\`\`json
{
  "title": "Missing repos"
}
\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan).toBeNull();
    });

    it('returns null when repos is not an array', () => {
      const output = `\`\`\`json
{
  "title": "Bad repos type",
  "repos": "live-api"
}
\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan).toBeNull();
    });

    it('handles empty output', () => {
      const plan = parsePlanFromOutput('');
      expect(plan).toBeNull();
    });
  });

  describe('edge cases', () => {
    it('prefers markdown code block over raw JSON', () => {
      const output = `
{"title": "Raw JSON", "repos": ["live-api"]}

\`\`\`json
{"title": "Code block JSON", "repos": ["live-web"]}
\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan?.title).toBe('Code block JSON');
      expect(plan?.repos).toContain('live-web');
    });

    it('handles special characters in strings', () => {
      const output = `\`\`\`json
{
  "title": "Fix \\"quoted\\" and special chars: <>&",
  "problem": "Line 1\\nLine 2",
  "repos": ["live-api"]
}
\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan).not.toBeNull();
      expect(plan?.title).toContain('quoted');
    });

    it('truncates very long slugs', () => {
      const output = `\`\`\`json
{
  "title": "This is an extremely long title that should be truncated when converted to a slug because it exceeds the maximum length allowed",
  "repos": ["live-api"]
}
\`\`\``;

      const plan = parsePlanFromOutput(output);

      expect(plan?.slug.length).toBeLessThanOrEqual(50);
    });
  });
});
