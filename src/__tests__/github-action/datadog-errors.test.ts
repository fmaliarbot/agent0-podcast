import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  ErrorTrackingResponseSchema,
  APMSearchResponseSchema,
  parseIgnoreFile,
  matchesIgnoreRules,
  loadIgnoreRules,
} from '../../github-action/datadog-errors';
import { DatadogError } from '../../github-action/types';

const FIXTURES_DIR = join(__dirname, 'fixtures');

// ---------------------------------------------------------------------------
// Error Tracking API Parsing
// ---------------------------------------------------------------------------

describe('ErrorTrackingResponseSchema', () => {
  it('validates a well-formed Error Tracking response with included issues', () => {
    const raw = JSON.parse(readFileSync(join(FIXTURES_DIR, 'error-tracking-response.json'), 'utf-8'));
    const result = ErrorTrackingResponseSchema.safeParse(raw);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.data).toHaveLength(3);
      expect(result.data.data[0].id).toBe('err-001');
      expect(result.data.data[0].attributes.total_count).toBe(42);
      expect(result.data.included).toHaveLength(3);
      expect(result.data.included![0].attributes.error_type).toBe('NilError');
      expect(result.data.included![0].attributes.service).toBe('live-api');
      expect(result.data.included![0].attributes.state).toBe('OPEN');
    }
  });

  it('handles empty response', () => {
    const result = ErrorTrackingResponseSchema.safeParse({ data: [] });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.data).toHaveLength(0);
      expect(result.data.included).toBeUndefined();
    }
  });

  it('fails on malformed response (missing data field)', () => {
    const result = ErrorTrackingResponseSchema.safeParse({ errors: 'something went wrong' });
    expect(result.success).toBe(false);
  });

  it('allows unexpected extra fields via passthrough', () => {
    const raw = {
      data: [{
        id: 'test-1',
        type: 'error_tracking_search_result',
        attributes: {
          total_count: 10,
          unexpected_field: 'should not cause failure',
        },
        also_unexpected: true,
      }],
      meta: { page: { total_count: 1 } },
    };
    const result = ErrorTrackingResponseSchema.safeParse(raw);
    expect(result.success).toBe(true);
  });

  it('validates response without included array (no ?include=issue)', () => {
    const raw = {
      data: [{
        id: 'test-1',
        type: 'error_tracking_search_result',
        attributes: { total_count: 5 },
      }],
    };
    const result = ErrorTrackingResponseSchema.safeParse(raw);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.included).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// APM Traces API Parsing
// ---------------------------------------------------------------------------

describe('APMSearchResponseSchema', () => {
  it('validates a well-formed APM response', () => {
    const raw = JSON.parse(readFileSync(join(FIXTURES_DIR, 'apm-traces-response.json'), 'utf-8'));
    const result = APMSearchResponseSchema.safeParse(raw);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.data).toHaveLength(2);
      expect(result.data.data[0].attributes.service).toBe('live-api');
    }
  });

  it('handles empty data array', () => {
    const result = APMSearchResponseSchema.safeParse({ data: [] });
    expect(result.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Ignore File Parsing
// ---------------------------------------------------------------------------

describe('parseIgnoreFile', () => {
  it('parses fingerprint rules', () => {
    const rules = parseIgnoreFile('fingerprint:abc123');
    expect(rules).toEqual([{ type: 'fingerprint', value: 'abc123' }]);
  });

  it('parses pattern rules', () => {
    const rules = parseIgnoreFile('pattern:*timeout*');
    expect(rules).toEqual([{ type: 'pattern', value: '*timeout*' }]);
  });

  it('ignores comment lines and blank lines', () => {
    const content = '# comment\n\nfingerprint:abc\n  # another comment\npattern:*err*\n';
    const rules = parseIgnoreFile(content);
    expect(rules).toHaveLength(2);
  });

  it('strips inline comments', () => {
    const rules = parseIgnoreFile('fingerprint:abc123    # Known error');
    expect(rules).toEqual([{ type: 'fingerprint', value: 'abc123' }]);
  });

  it('treats bare lines as patterns', () => {
    const rules = parseIgnoreFile('some error text');
    expect(rules).toEqual([{ type: 'pattern', value: 'some error text' }]);
  });

  it('parses the sample ignore file correctly', () => {
    const content = readFileSync(join(FIXTURES_DIR, 'agent0-ignore-sample'), 'utf-8');
    const rules = parseIgnoreFile(content);
    expect(rules).toHaveLength(4);
    expect(rules[0]).toEqual({ type: 'fingerprint', value: 'fp-known-rate-limit' });
    expect(rules[1]).toEqual({ type: 'pattern', value: '*timeout*' });
  });
});

// ---------------------------------------------------------------------------
// Ignore Rule Matching
// ---------------------------------------------------------------------------

describe('matchesIgnoreRules', () => {
  const makeError = (overrides: Partial<DatadogError> = {}): DatadogError => ({
    id: 'test-1',
    source: 'error_tracking',
    title: 'Test Error',
    message: 'Test error message',
    service: 'test-service',
    count: 1,
    firstSeen: '2026-02-10T00:00:00Z',
    lastSeen: '2026-02-10T00:00:00Z',
    tags: [],
    fingerprint: 'fp-test',
    ...overrides,
  });

  it('matches by fingerprint (exact)', () => {
    const rules = [{ type: 'fingerprint' as const, value: 'fp-test' }];
    expect(matchesIgnoreRules(makeError(), rules)).toBe(true);
  });

  it('does not match wrong fingerprint', () => {
    const rules = [{ type: 'fingerprint' as const, value: 'fp-other' }];
    expect(matchesIgnoreRules(makeError(), rules)).toBe(false);
  });

  it('matches by pattern against title', () => {
    const rules = [{ type: 'pattern' as const, value: '*Error*' }];
    expect(matchesIgnoreRules(makeError({ title: 'NilError in Controller' }), rules)).toBe(true);
  });

  it('matches by pattern against message', () => {
    const rules = [{ type: 'pattern' as const, value: '*timeout*' }];
    expect(matchesIgnoreRules(makeError({ message: 'Connection timeout after 30s' }), rules)).toBe(true);
  });

  it('pattern matching is case insensitive', () => {
    const rules = [{ type: 'pattern' as const, value: '*TIMEOUT*' }];
    expect(matchesIgnoreRules(makeError({ title: 'timeout error' }), rules)).toBe(true);
  });

  it('returns false when no rules match', () => {
    const rules = [
      { type: 'fingerprint' as const, value: 'fp-other' },
      { type: 'pattern' as const, value: '*unrelated*' },
    ];
    expect(matchesIgnoreRules(makeError(), rules)).toBe(false);
  });

  it('returns false with empty rules', () => {
    expect(matchesIgnoreRules(makeError(), [])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// loadIgnoreRules
// ---------------------------------------------------------------------------

describe('loadIgnoreRules', () => {
  it('returns empty array when .agent0-ignore does not exist', () => {
    const rules = loadIgnoreRules('/nonexistent/path');
    expect(rules).toEqual([]);
  });
});
