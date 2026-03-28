import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  buildCostReport,
  buildCostTable,
  parseCostEntriesFromComment,
} from '../../github-action/cost-tracker';
import { CostEntry } from '../../github-action/types';

const FIXTURES_DIR = join(__dirname, 'fixtures');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCostEntry(overrides: Partial<CostEntry> = {}): CostEntry {
  return {
    timestamp: '2026-02-10T12:00:00Z',
    action: 'initial_investigation',
    costUsd: 1.23,
    inputTokens: 45200,
    outputTokens: 12800,
    turns: 8,
    modelUsage: {
      sonnet: { inputTokens: 40000, outputTokens: 11000, costUsd: 1.0 },
      haiku: { inputTokens: 5200, outputTokens: 1800, costUsd: 0.23 },
    },
    durationMs: 154000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// buildCostReport
// ---------------------------------------------------------------------------

describe('buildCostReport', () => {
  it('generates report from single entry', () => {
    const entry = makeCostEntry();
    const report = buildCostReport('fp-abc', [entry]);
    expect(report.errorFingerprint).toBe('fp-abc');
    expect(report.totalCostUsd).toBeCloseTo(1.23);
    expect(report.totalInputTokens).toBe(45200);
    expect(report.totalOutputTokens).toBe(12800);
    expect(report.totalTurns).toBe(8);
  });

  it('generates cumulative totals from multiple entries', () => {
    const entries = [
      makeCostEntry({ costUsd: 1.23, inputTokens: 45200, outputTokens: 12800, turns: 8 }),
      makeCostEntry({ action: 'review_revision', costUsd: 0.87, inputTokens: 32100, outputTokens: 9400, turns: 5 }),
    ];
    const report = buildCostReport('fp-abc', entries);
    expect(report.totalCostUsd).toBeCloseTo(2.10);
    expect(report.totalInputTokens).toBe(77300);
    expect(report.totalOutputTokens).toBe(22200);
    expect(report.totalTurns).toBe(13);
  });

  it('handles empty entries', () => {
    const report = buildCostReport('fp-abc', []);
    expect(report.totalCostUsd).toBe(0);
    expect(report.totalInputTokens).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// buildCostTable
// ---------------------------------------------------------------------------

describe('buildCostTable', () => {
  it('generates markdown table from single entry', () => {
    const table = buildCostTable([makeCostEntry()]);
    expect(table).toContain('## Agent0 Investigation Cost');
    expect(table).toContain('Initial investigation');
    expect(table).toContain('$1.23');
    expect(table).toContain('**Cumulative**');
  });

  it('generates table with multiple entries', () => {
    const entries = [
      makeCostEntry(),
      makeCostEntry({ action: 'review_revision', costUsd: 0.87 }),
    ];
    const table = buildCostTable(entries);
    expect(table).toContain('Initial investigation');
    expect(table).toContain('Review revision');
    expect(table).toContain('**$2.10**');
  });

  it('includes model breakdown when available', () => {
    const table = buildCostTable([makeCostEntry()]);
    expect(table).toContain('Model breakdown:');
    expect(table).toContain('sonnet');
    expect(table).toContain('haiku');
  });

  it('handles zero-cost entry', () => {
    const entry = makeCostEntry({
      action: 'learn',
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
      modelUsage: {},
      durationMs: 0,
    });
    const table = buildCostTable([entry]);
    expect(table).toContain('$0.00');
    expect(table).toContain('Learning extraction');
  });
});

// ---------------------------------------------------------------------------
// parseCostEntriesFromComment
// ---------------------------------------------------------------------------

describe('parseCostEntriesFromComment', () => {
  it('parses entries from a cost comment', () => {
    const comment = readFileSync(join(FIXTURES_DIR, 'cost-comment.md'), 'utf-8');
    const entries = parseCostEntriesFromComment(comment);
    expect(entries).toHaveLength(2);
    expect(entries[0].action).toBe('initial_investigation');
    expect(entries[0].costUsd).toBeCloseTo(1.23);
    expect(entries[1].action).toBe('review_revision');
    expect(entries[1].costUsd).toBeCloseTo(0.87);
  });

  it('returns empty array for comment without table', () => {
    const entries = parseCostEntriesFromComment('Just a regular comment');
    expect(entries).toEqual([]);
  });

  it('skips the cumulative row', () => {
    const comment = readFileSync(join(FIXTURES_DIR, 'cost-comment.md'), 'utf-8');
    const entries = parseCostEntriesFromComment(comment);
    // Should not include the Cumulative row
    const cumulative = entries.find((e) => e.action === 'initial_investigation' && e.costUsd === 2.10);
    expect(cumulative).toBeUndefined();
  });

  it('creates new comment when none exists', () => {
    const table = buildCostTable([makeCostEntry()]);
    expect(table).toContain('| Interaction |');
    expect(table).toContain('| Initial investigation |');
  });
});
