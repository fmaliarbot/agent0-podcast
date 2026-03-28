import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  parseMarkdownWithFrontmatter,
  writeMarkdownWithFrontmatter,
} from '../../memory/markdown';
import type {
  IncidentFrontmatter,
  InvestigationFrontmatter,
  ParsedMemory,
} from '../../memory/types';

describe('markdown utilities', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-markdown-test-'));
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  describe('parseMarkdownWithFrontmatter', () => {
    it('parses incident frontmatter correctly', async () => {
      const content = `---
type: incident
channel: incident-checkout-jan15
slack_link: https://fanatics.slack.com/archives/C123/p456
started: "2024-01-15T10:30:00Z"
updated: "2024-01-15T14:00:00Z"
people: ["alice", "bob"]
status: resolved
---

# Checkout Timeouts

## Summary
Checkout timing out due to Redis connection pool exhaustion.
`;
      const filePath = path.join(testDir, 'incident.md');
      fs.writeFileSync(filePath, content);

      const result = await parseMarkdownWithFrontmatter(filePath);

      expect(result).not.toBeNull();
      expect(result?.frontmatter.type).toBe('incident');
      const fm = result?.frontmatter as IncidentFrontmatter;
      expect(fm.channel).toBe('incident-checkout-jan15');
      expect(fm.slack_link).toBe('https://fanatics.slack.com/archives/C123/p456');
      expect(fm.started).toBe('2024-01-15T10:30:00Z');
      expect(fm.updated).toBe('2024-01-15T14:00:00Z');
      expect(fm.people).toEqual(['alice', 'bob']);
      expect(fm.status).toBe('resolved');
      expect(result?.content).toContain('# Checkout Timeouts');
      expect(result?.content).toContain('Redis connection pool exhaustion');
    });

    it('parses investigation frontmatter correctly', async () => {
      const content = `---
type: investigation
thread_ts: "1704067200.123456"
channel: engineering
slack_link: https://fanatics.slack.com/archives/C789/p1704067200123456
date: "2024-01-15"
requested_by: mike
---

# Investigation: Checkout Slowness

## Question
"Why are checkouts slow?"

## Findings
- Found N+1 query in OrderService.checkout()
`;
      const filePath = path.join(testDir, 'investigation.md');
      fs.writeFileSync(filePath, content);

      const result = await parseMarkdownWithFrontmatter(filePath);

      expect(result).not.toBeNull();
      expect(result?.frontmatter.type).toBe('investigation');
      const fm = result?.frontmatter as InvestigationFrontmatter;
      expect(fm.thread_ts).toBe('1704067200.123456');
      expect(fm.channel).toBe('engineering');
      expect(fm.date).toBe('2024-01-15');
      expect(fm.requested_by).toBe('mike');
      expect(result?.content).toContain('# Investigation: Checkout Slowness');
    });

    it('returns null for invalid frontmatter', async () => {
      const content = `---
invalid yaml: [
---

# No Valid Frontmatter
`;
      const filePath = path.join(testDir, 'invalid.md');
      fs.writeFileSync(filePath, content);

      const result = await parseMarkdownWithFrontmatter(filePath);

      expect(result).toBeNull();
    });

    it('returns null for missing type field', async () => {
      const content = `---
channel: test-channel
---

# Missing Type
`;
      const filePath = path.join(testDir, 'no-type.md');
      fs.writeFileSync(filePath, content);

      const result = await parseMarkdownWithFrontmatter(filePath);

      expect(result).toBeNull();
    });

    it('returns null for non-existent file', async () => {
      const result = await parseMarkdownWithFrontmatter('/non/existent/file.md');
      expect(result).toBeNull();
    });

    it('extracts content without frontmatter', async () => {
      const content = `---
type: incident
channel: test-channel
---

# Just Content

This is the body text.
No frontmatter delimiters here.
`;
      const filePath = path.join(testDir, 'content.md');
      fs.writeFileSync(filePath, content);

      const result = await parseMarkdownWithFrontmatter(filePath);

      expect(result).not.toBeNull();
      expect(result?.content).not.toContain('---');
      expect(result?.content).toContain('# Just Content');
      expect(result?.content).toContain('This is the body text.');
    });

    it('handles empty content after frontmatter', async () => {
      const content = `---
type: incident
channel: empty-content
---
`;
      const filePath = path.join(testDir, 'empty.md');
      fs.writeFileSync(filePath, content);

      const result = await parseMarkdownWithFrontmatter(filePath);

      expect(result).not.toBeNull();
      expect(result?.content.trim()).toBe('');
    });
  });

  describe('writeMarkdownWithFrontmatter', () => {
    it('writes incident markdown with correct frontmatter', async () => {
      const frontmatter: IncidentFrontmatter = {
        type: 'incident',
        channel: 'incident-test-channel',
        slack_link: 'https://slack.com/test',
        started: '2024-01-15T10:00:00Z',
        people: ['alice', 'bob'],
        status: 'resolved',
      };
      const content = `# Test Incident

## Summary
This is a test incident.
`;
      const filePath = path.join(testDir, 'output.md');

      await writeMarkdownWithFrontmatter(filePath, frontmatter, content);

      // Verify file was written
      expect(fs.existsSync(filePath)).toBe(true);

      // Read and parse to verify
      const result = await parseMarkdownWithFrontmatter(filePath);
      expect(result).not.toBeNull();
      expect(result?.frontmatter.type).toBe('incident');
      expect((result?.frontmatter as IncidentFrontmatter).channel).toBe('incident-test-channel');
      expect((result?.frontmatter as IncidentFrontmatter).people).toEqual(['alice', 'bob']);
      expect(result?.content).toContain('# Test Incident');
    });

    it('writes investigation markdown with correct frontmatter', async () => {
      const frontmatter: InvestigationFrontmatter = {
        type: 'investigation',
        thread_ts: '1234567890.123456',
        channel: 'engineering',
        date: '2024-01-20',
        requested_by: 'alice',
      };
      const content = `# Investigation: Test

## Findings
- Found the issue
`;
      const filePath = path.join(testDir, 'investigation-output.md');

      await writeMarkdownWithFrontmatter(filePath, frontmatter, content);

      const result = await parseMarkdownWithFrontmatter(filePath);
      expect(result).not.toBeNull();
      expect(result?.frontmatter.type).toBe('investigation');
      expect((result?.frontmatter as InvestigationFrontmatter).thread_ts).toBe(
        '1234567890.123456'
      );
      expect(result?.content).toContain('# Investigation: Test');
    });

    it('creates parent directories if needed', async () => {
      const frontmatter: IncidentFrontmatter = {
        type: 'incident',
        channel: 'nested-test',
      };
      const content = '# Nested\n\nContent here.';
      const filePath = path.join(testDir, 'nested', 'deep', 'path', 'file.md');

      await writeMarkdownWithFrontmatter(filePath, frontmatter, content);

      expect(fs.existsSync(filePath)).toBe(true);
      const result = await parseMarkdownWithFrontmatter(filePath);
      expect(result?.frontmatter.type).toBe('incident');
    });

    it('overwrites existing file', async () => {
      const filePath = path.join(testDir, 'overwrite.md');

      // Write initial content
      const frontmatter1: IncidentFrontmatter = {
        type: 'incident',
        channel: 'original',
      };
      await writeMarkdownWithFrontmatter(filePath, frontmatter1, '# Original');

      // Overwrite
      const frontmatter2: IncidentFrontmatter = {
        type: 'incident',
        channel: 'updated',
      };
      await writeMarkdownWithFrontmatter(filePath, frontmatter2, '# Updated');

      const result = await parseMarkdownWithFrontmatter(filePath);
      expect((result?.frontmatter as IncidentFrontmatter).channel).toBe('updated');
      expect(result?.content).toContain('# Updated');
    });
  });
});
