# E2E Test Review Criteria

This document outlines what can be verified automatically in E2E tests versus what requires manual or Claude-assisted review.

## Automated Verification (Deterministic)

The E2E test suite automatically verifies these aspects:

### Code Change Workflow

| Check | Test File | Verification Method |
|-------|-----------|---------------------|
| NATS connection | `code-change.e2e.test.ts` | Subscribe succeeds without error |
| Daemon responds | `code-change.e2e.test.ts` | Status message received within timeout |
| Status transitions | `code-change.e2e.test.ts` | `planning` → `awaiting_approval` → `aborted`/`completed` |
| Mock ticket created | `code-change.e2e.test.ts` | `ticket.identifier` matches `/^(TEST\|IRB\|LBB\|MKT)-\d+$/` |
| Plan has required fields | `code-change.e2e.test.ts` | `plan.summary` exists and is truthy |
| Ticket URL format | `code-change.e2e.test.ts` | `ticket.url` contains `linear.app` |
| Timeout handling | `code-change.e2e.test.ts` | Test completes within `E2E_TIMEOUT` |
| Abort handling | `code-change.e2e.test.ts` | `aborted` status received after rejection |

### Investigation Workflow

| Check | Test File | Verification Method |
|-------|-----------|---------------------|
| Response received | `investigation.e2e.test.ts` | At least one response chunk received |
| Streaming works | `investigation.e2e.test.ts` | Multiple chunks received |
| Completion signaled | `investigation.e2e.test.ts` | Final chunk has `isComplete: true` |
| Context passed | `investigation.e2e.test.ts` | Request with context completes successfully |
| Message structure | `investigation.e2e.test.ts` | Chunks have required fields (`id`, `chunk`, `chunkType`, `isComplete`) |

## Manual/Claude Review (Non-Deterministic)

These aspects require human judgment or Claude assistance to evaluate quality:

### Plan Quality Assessment

When reviewing a generated plan, check:

- [ ] **Scope appropriateness**: Does the plan address the request without over-engineering?
- [ ] **Step clarity**: Are steps specific and actionable?
- [ ] **Repository selection**: Are the correct repositories identified?
- [ ] **Logical ordering**: Do steps follow a sensible sequence?
- [ ] **Completeness**: Does the plan cover all aspects of the request?
- [ ] **Test coverage mention**: Does the plan include testing strategy?

**Example review prompt for Claude:**
```
Review this implementation plan for quality:
- Is the scope appropriate for the request?
- Are the steps clear and actionable?
- Are there any missing steps?
- Is the testing strategy adequate?

[paste plan here]
```

### Code Change Assessment

After execution, review the actual code changes:

- [ ] **Matches plan**: Do changes align with the approved plan?
- [ ] **No unrelated changes**: Are there any changes not mentioned in the plan?
- [ ] **Code quality**: Does the code follow project conventions?
- [ ] **Test coverage**: Are appropriate tests added/modified?
- [ ] **No regressions**: Do existing tests still pass?

**Example review prompt for Claude:**
```
Compare these code changes against the implementation plan:
- Do the changes match what was planned?
- Are there any unrelated modifications?
- Is the code quality acceptable?

Plan:
[paste plan]

Changes:
[paste diff or PR link]
```

### PR Description Assessment

- [ ] **Clear summary**: Does the PR describe what changed and why?
- [ ] **References ticket**: Is the Linear ticket linked?
- [ ] **Test instructions**: Are there instructions for testing?
- [ ] **Breaking changes**: Are any breaking changes documented?

### Error Message Quality

When errors occur, evaluate:

- [ ] **Clarity**: Is the error message understandable?
- [ ] **Actionable**: Does it suggest how to resolve the issue?
- [ ] **Context**: Does it include relevant context (request ID, step, etc.)?
- [ ] **No sensitive data**: Does it avoid exposing secrets or PII?

## Running E2E Tests

### Prerequisites

1. NATS server running locally or via `NATS_URL` env var
2. Ollama running with guard model (optional, for guard tests)
3. Claude CLI authenticated

### Commands

```bash
# Run all E2E tests
npm run test:e2e

# Run with debug output
E2E_DEBUG=true npm run test:e2e

# Run specific test file
npm run test:e2e -- code-change.e2e.test.ts

# Run with longer timeout
npm run test:e2e -- --testTimeout=300000
```

### Test Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `NATS_URL` | `nats://localhost:4222` | NATS server URL |
| `E2E_DEBUG` | `false` | Enable verbose daemon output |
| `LINEAR_MOCK_MODE` | `true` | Always mock Linear in E2E tests |

## Interpreting Test Results

### Successful Run

```
✓ Code Change E2E > smoke test (abort at approval) > transitions through planning to awaiting_approval then aborts
✓ Code Change E2E > status transitions > receives status updates in correct order
✓ Investigation E2E > basic investigation > completes a simple investigation request
```

### Common Failures

| Failure | Likely Cause | Resolution |
|---------|--------------|------------|
| `NATS not available` | NATS server not running | Start NATS: `nats-server` |
| `Daemon did not become ready` | Daemon startup error | Check E2E_DEBUG output |
| `Timeout waiting for status` | Claude taking too long | Increase timeout or simplify prompt |
| `Missing ticket info` | Linear mock not working | Check `LINEAR_MOCK_MODE=true` |

## Adding New E2E Tests

When adding new E2E tests:

1. **Add to appropriate test file**: `code-change.e2e.test.ts` or `investigation.e2e.test.ts`
2. **Use helpers**: Import from `./helpers.ts`
3. **Set appropriate timeouts**: E2E tests need longer timeouts (60s+)
4. **Check prerequisites**: Skip gracefully if NATS unavailable
5. **Clean up**: Ensure daemon is killed in `afterAll`
6. **Document**: Update this file if adding new verification criteria

### Template

```typescript
it(
  'describes what is being tested',
  async () => {
    if (!natsAvailable || !nats || !daemon) {
      console.log('Skipping: prerequisites not available');
      return;
    }

    const requestId = generateRequestId();
    // ... test implementation ...

    expect(result).toBe(expected);
    console.log('[E2E] Test completed successfully');
  },
  E2E_TIMEOUT
);
```

## Continuous Integration

E2E tests are designed to run in CI but require:

1. NATS server available (can use NATS container)
2. Claude CLI authenticated (requires API key)
3. Sufficient timeout for Claude responses

Recommended CI configuration:
```yaml
e2e-tests:
  services:
    - nats:latest
  env:
    NATS_URL: nats://nats:4222
    LINEAR_MOCK_MODE: true
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
  timeout: 15m
```
