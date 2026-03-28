import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { detectRunMode } from '../../github-action/entrypoint';

// ---------------------------------------------------------------------------
// detectRunMode
// ---------------------------------------------------------------------------

describe('detectRunMode', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    // Reset env vars
    delete process.env.GITHUB_EVENT_NAME;
    delete process.env.RUN_MODE;
    delete process.env.PR_MERGED;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('detects cron mode from schedule event', () => {
    process.env.GITHUB_EVENT_NAME = 'schedule';
    expect(detectRunMode()).toBe('cron');
  });

  it('detects cron mode from workflow_dispatch event', () => {
    process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
    expect(detectRunMode()).toBe('cron');
  });

  it('detects pr_review mode from pull_request_review event', () => {
    process.env.GITHUB_EVENT_NAME = 'pull_request_review';
    expect(detectRunMode()).toBe('pr_review');
  });

  it('detects learn mode from pull_request event when merged', () => {
    process.env.GITHUB_EVENT_NAME = 'pull_request';
    process.env.PR_MERGED = 'true';
    expect(detectRunMode()).toBe('learn');
  });

  it('respects explicit RUN_MODE override', () => {
    process.env.GITHUB_EVENT_NAME = 'schedule';
    process.env.RUN_MODE = 'pr_review';
    expect(detectRunMode()).toBe('pr_review');
  });

  it('respects learn RUN_MODE override', () => {
    process.env.RUN_MODE = 'learn';
    expect(detectRunMode()).toBe('learn');
  });

  it('returns null for pull_request event that was not merged', () => {
    process.env.GITHUB_EVENT_NAME = 'pull_request';
    process.env.PR_MERGED = 'false';
    expect(detectRunMode()).toBeNull();
  });

  it('throws for unknown event type', () => {
    process.env.GITHUB_EVENT_NAME = 'issues';
    expect(() => detectRunMode()).toThrow('Unknown GitHub event');
  });
});
