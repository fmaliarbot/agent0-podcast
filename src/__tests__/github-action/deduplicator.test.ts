import { describe, it, expect } from 'vitest';
import { extractFilesFromStacktrace, hasFileOverlap } from '../../github-action/deduplicator';
import { DatadogError, PRWithFiles } from '../../github-action/types';

// ---------------------------------------------------------------------------
// extractFilesFromStacktrace
// ---------------------------------------------------------------------------

describe('extractFilesFromStacktrace', () => {
  it('returns empty array for undefined stacktrace', () => {
    expect(extractFilesFromStacktrace(undefined)).toEqual([]);
  });

  it('returns empty array for empty string', () => {
    expect(extractFilesFromStacktrace('')).toEqual([]);
  });

  it('parses Elixir stacktrace file paths', () => {
    const stack = `(live_api 0.1.0) lib/zero/accounts.ex:42: Zero.Accounts.get_user!/1
(live_api 0.1.0) lib/zero_web/controllers/user_controller.ex:15: ZeroWeb.UserController.show/2
(phoenix 1.7.0) lib/phoenix/router.ex:432: Phoenix.Router.__call__/5`;

    const files = extractFilesFromStacktrace(stack);
    expect(files).toContain('lib/zero/accounts.ex');
    expect(files).toContain('lib/zero_web/controllers/user_controller.ex');
    expect(files).toContain('lib/phoenix/router.ex');
  });

  it('parses JavaScript/Node stacktrace file paths', () => {
    const stack = `Error: Cannot read property 'email' of null
    at UserService.getProfile (src/services/user-service.ts:42:15)
    at /app/src/controllers/user-controller.ts:18:23
    at Layer.handle [as handle_request] (node_modules/express/lib/router/layer.js:95:5)`;

    const files = extractFilesFromStacktrace(stack);
    expect(files).toContain('src/services/user-service.ts');
    expect(files).toContain('src/controllers/user-controller.ts');
  });

  it('parses Go stacktrace file paths', () => {
    const stack = `goroutine 1 [running]:
main.processPayment(0xc000014000, 0x10)
    cmd/server/main.go:45 +0x92
handlers/payment.go:67
    handlers/payment.go:67 +0x45
internal/api/router.go:128
    internal/api/router.go:128 +0x112`;

    const files = extractFilesFromStacktrace(stack);
    expect(files).toContain('cmd/server/main.go');
    expect(files).toContain('handlers/payment.go');
    expect(files).toContain('internal/api/router.go');
  });

  it('deduplicates file paths', () => {
    const stack = `(live_api 0.1.0) lib/zero/accounts.ex:42: Zero.Accounts.get_user!/1
(live_api 0.1.0) lib/zero/accounts.ex:50: Zero.Accounts.update_user/2`;

    const files = extractFilesFromStacktrace(stack);
    // Should have only one entry for accounts.ex
    const accountsCount = files.filter((f) => f.includes('accounts.ex')).length;
    expect(accountsCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// hasFileOverlap
// ---------------------------------------------------------------------------

describe('hasFileOverlap', () => {
  const makeError = (stackTrace?: string): DatadogError => ({
    id: 'test-1',
    source: 'error_tracking',
    title: 'Test Error',
    message: 'Test',
    service: 'test',
    count: 1,
    firstSeen: '2026-02-10T00:00:00Z',
    lastSeen: '2026-02-10T00:00:00Z',
    tags: [],
    fingerprint: 'fp-test',
    stackTrace,
  });

  const prs: PRWithFiles[] = [
    {
      number: 42,
      files: [
        { filename: 'lib/zero/accounts.ex' },
        { filename: 'lib/zero_web/controllers/user_controller.ex' },
      ],
    },
    {
      number: 43,
      files: [
        { filename: 'src/services/payment.ts' },
      ],
    },
  ];

  it('detects overlap when stacktrace files match PR files', () => {
    const error = makeError(
      '(live_api 0.1.0) lib/zero/accounts.ex:42: Zero.Accounts.get_user!/1',
    );
    const result = hasFileOverlap(error, prs);
    expect(result).not.toBeNull();
    expect(result?.number).toBe(42);
  });

  it('returns null when no overlap', () => {
    const error = makeError(
      '(live_api 0.1.0) lib/zero/streams.ex:10: Zero.Streams.list/0',
    );
    const result = hasFileOverlap(error, prs);
    expect(result).toBeNull();
  });

  it('returns null for errors with no stacktrace', () => {
    const error = makeError(undefined);
    const result = hasFileOverlap(error, prs);
    expect(result).toBeNull();
  });

  it('returns null for errors with unparseable stacktrace', () => {
    const error = makeError('This is not a real stacktrace');
    const result = hasFileOverlap(error, prs);
    expect(result).toBeNull();
  });

  it('returns null when no open PRs', () => {
    const error = makeError(
      '(live_api 0.1.0) lib/zero/accounts.ex:42: Zero.Accounts.get_user!/1',
    );
    const result = hasFileOverlap(error, []);
    expect(result).toBeNull();
  });
});
