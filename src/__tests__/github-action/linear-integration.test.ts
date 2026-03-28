import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  buildLinearBranchName,
  extractTicketIdFromBranch,
  resetTeamCache,
} from '../../github-action/linear-integration';

// ---------------------------------------------------------------------------
// buildLinearBranchName
// ---------------------------------------------------------------------------

describe('buildLinearBranchName', () => {
  it('generates a branch name from ticket ID and error title', () => {
    const branch = buildLinearBranchName('ROB-456', 'POST https://chat.stream-io-api.com/moderation/ban -> 400');
    expect(branch).toBe('agent0/rob-456-post-https-chat-stream-io-api-com-moderation-ban-400');
  });

  it('lowercases the ticket identifier', () => {
    const branch = buildLinearBranchName('ROB-123', 'NilError');
    expect(branch).toMatch(/^agent0\/rob-123-/);
  });

  it('converts title to kebab-case', () => {
    const branch = buildLinearBranchName('ROB-1', 'Cannot read property email of null');
    expect(branch).toBe('agent0/rob-1-cannot-read-property-email-of-null');
  });

  it('strips special characters from title', () => {
    const branch = buildLinearBranchName('ROB-1', 'Error: (Ecto.NoResultsError) expected at least one result');
    expect(branch).toBe('agent0/rob-1-error-ecto-noresultserror-expected-at-least-one-result');
  });

  it('truncates to 70 characters max', () => {
    const longTitle = 'This is a very long error title that should be truncated because it exceeds the maximum branch name length we allow';
    const branch = buildLinearBranchName('ROB-456', longTitle);
    expect(branch.length).toBeLessThanOrEqual(70);
    expect(branch).toMatch(/^agent0\/rob-456-/);
    // Should not end with a hyphen
    expect(branch).not.toMatch(/-$/);
  });

  it('handles empty title', () => {
    const branch = buildLinearBranchName('ROB-1', '');
    expect(branch).toBe('agent0/rob-1-');
  });

  it('handles title with only special characters', () => {
    const branch = buildLinearBranchName('ROB-1', '!@#$%^&*()');
    expect(branch).toBe('agent0/rob-1-');
  });
});

// ---------------------------------------------------------------------------
// extractTicketIdFromBranch
// ---------------------------------------------------------------------------

describe('extractTicketIdFromBranch', () => {
  it('extracts ticket ID from standard branch name', () => {
    expect(extractTicketIdFromBranch('agent0/rob-456-fix-stream-io-error')).toBe('ROB-456');
  });

  it('handles uppercase input', () => {
    expect(extractTicketIdFromBranch('agent0/ROB-123-fix-something')).toBe('ROB-123');
  });

  it('returns null for non-agent0 branches', () => {
    expect(extractTicketIdFromBranch('feature/my-feature')).toBeNull();
  });

  it('returns null for old-style error patrol branches', () => {
    expect(extractTicketIdFromBranch('agent0/error-abc123-2026-02-10')).toBeNull();
  });

  it('returns null for branches without a ticket number', () => {
    expect(extractTicketIdFromBranch('agent0/fix-something')).toBeNull();
  });

  it('handles multi-letter team keys', () => {
    expect(extractTicketIdFromBranch('agent0/eng-1234-fix-auth')).toBe('ENG-1234');
  });
});

// ---------------------------------------------------------------------------
// resetTeamCache
// ---------------------------------------------------------------------------

describe('resetTeamCache', () => {
  it('does not throw', () => {
    expect(() => resetTeamCache()).not.toThrow();
  });
});
