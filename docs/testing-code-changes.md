# Testing the Code Change Workflow

This guide covers how to test the Agent0 code change workflow, from quick smoke tests to full end-to-end verification.

## Prerequisites

### Required
- Node.js 20+
- Claude CLI installed and authenticated (`claude --version`)
- NATS server access (local or cloud)

### Environment Variables

Create a `.env` file or export these:

```bash
# NATS Connection
NATS_URL=nats://localhost:4222        # Or your NATS cloud URL
NATS_CREDENTIALS=/path/to/creds.creds # If using NATS cloud

# Repository Paths
MAIN_REPO_PATH=/path/to/live-api
WORKTREE_BASE_PATH=/tmp/agent0-worktrees

# Claude Configuration
CLAUDE_MODEL=opus                      # or sonnet, haiku
MCP_CONFIG_PATH=~/.claude/mcp.json

# Linear (optional - use mock mode for testing)
LINEAR_API_KEY=lin_api_...            # Real API key
LINEAR_MOCK_MODE=true                  # Set to skip Linear API calls

# Plans Repository (optional)
PLANS_REPO_PATH=/path/to/plans
```

---

## Quick Smoke Test (5 minutes)

Fastest way to verify the system works. Uses mock mode and aborts before execution.

### Terminal 1: Start Daemon (Mock Mode)
```bash
cd /path/to/agent0
LINEAR_MOCK_MODE=true npm run dev:daemon
```

**Expected output:**
```
============================================================
Agent0 Investigation Daemon
============================================================
[Coordinator] Linear mock mode enabled - skipping team load
[Coordinator] Initialized
[Daemon] Code change coordinator initialized
Daemon is ready and listening for investigation requests
============================================================
```

### Terminal 2: Send Test Request
```bash
npm run test:codechange "test request - please analyze and create a simple plan"
```

**Expected flow:**
1. `[Status] planning` - Daemon spawns Claude for planning
2. Wait ~30-60 seconds for Claude to analyze
3. `[Status] awaiting_approval` - Plan ready
4. Type `abort` to cancel (skip execution for smoke test)
5. `[Status] aborted` - Clean exit

### What to Verify
- [ ] Daemon receives request (check daemon logs)
- [ ] Status transitions: `planning` → `awaiting_approval` → `aborted`
- [ ] Mock ticket created (e.g., `TEST-1234`)
- [ ] No errors in either terminal

---

## Full End-to-End Test (15-30 minutes)

Complete workflow including PR creation.

### Step 1: Start Daemon
```bash
# With real Linear (creates actual tickets)
npm run dev:daemon

# Or with mock Linear (recommended for testing)
LINEAR_MOCK_MODE=true npm run dev:daemon
```

### Step 2: Send Code Change Request
```bash
# Reference a real ticket pattern to test team resolution
npm run test:codechange "implement IRB-999: add a simple hello world function to live-api" --app live-api
```

### Step 3: Monitor Planning Phase
Watch daemon logs for:
```
[Daemon] Received code change request: <uuid>
[Daemon] Spawning planning session...
[CodeChange] Investigating and creating implementation plan...
```

### Step 4: Review and Approve Plan
When CLI shows `awaiting_approval`:
1. Review the plan summary
2. Check mock ticket URL (or real Linear ticket)
3. Optionally check plan file in @plans repo
4. Type `go` to proceed

### Step 5: Monitor Execution
Watch for:
```
[Status] executing
  Creating worktrees and spawning agents...
  [live-api] running
```

### Step 6: Verify Completion
```
[Status] completed
============================================================
CODE CHANGE COMPLETE
============================================================
Ticket: https://linear.app/mock/issue/IRB-1234
Pull Requests:
  [live-api] https://github.com/org/repo/pull/123
```

### What to Verify
- [ ] Plan JSON parsed correctly (check daemon logs)
- [ ] Linear ticket created (mock or real)
- [ ] Plan file written to @plans repo (if configured)
- [ ] Worktree created for code changes
- [ ] Claude made code changes
- [ ] PR created (check GitHub)
- [ ] Status transitions correct throughout

---

## Component Testing

### NATS Connectivity
```bash
# Test basic NATS connection
npm run test -- --testPathPattern=nats
```

### Plan Parsing
```bash
# Test JSON extraction from Claude output
npm run test -- --testPathPattern=plan-parser
```

### PR URL Extraction
```bash
# Test GitHub URL regex
npm run test -- --testPathPattern=pr-url
```

### Run All Unit Tests
```bash
npm run test
```

### Run with Coverage
```bash
npm run test:coverage
```

---

## Troubleshooting

### NATS Connection Failed
```
Error: CONNECTION_REFUSED
```
**Fix:** Ensure NATS server is running:
```bash
# Local NATS
docker run -p 4222:4222 nats:latest

# Or check NATS_URL environment variable
```

### Claude CLI Not Found
```
Error: spawn claude ENOENT
```
**Fix:** Install and authenticate Claude CLI:
```bash
# Check installation
claude --version

# Re-authenticate if needed
claude auth login
```

### Plan JSON Parsing Failed
```
[Daemon] No JSON plan found in output
```
**Causes:**
- Claude didn't output valid JSON
- JSON was malformed
- Missing required fields

**Fix:** Check Claude's output in daemon logs. The JSON should have:
```json
{
  "title": "...",
  "slug": "...",
  "problem": "...",
  "affectedFiles": [...],
  "steps": [...],
  "testingPlan": "...",
  "repos": [...]
}
```

### Worktree Creation Failed
```
Error: fatal: 'path' already exists
```
**Fix:** Clean up stale worktrees:
```bash
cd /path/to/live-api
git worktree prune
git worktree list
```

### Linear API Error (when not in mock mode)
```
[Coordinator] Failed to load Linear teams
```
**Fix:** Check LINEAR_API_KEY or use `LINEAR_MOCK_MODE=true`

---

## Verification Checklist

### What Claude Can Verify (Automated)
- [x] NATS messages sent/received
- [x] Status transitions correct
- [x] Plan JSON valid
- [x] PR URL extracted from output
- [x] Unit tests pass

### What User Must Verify (Manual)
- [ ] Daemon logs look correct
- [ ] Plan file written to @plans repo
- [ ] Linear ticket created (if not mock mode)
- [ ] PR visible in GitHub
- [ ] Code changes are sensible

---

## Test Scenarios

### Scenario 1: Happy Path
```bash
LINEAR_MOCK_MODE=true npm run dev:daemon
npm run test:codechange "add a simple utility function" --app live-api
# Approve with "go"
# Verify PR created
```

### Scenario 2: User Abort
```bash
LINEAR_MOCK_MODE=true npm run dev:daemon
npm run test:codechange "make some changes"
# Reject with "abort"
# Verify clean termination
```

### Scenario 3: Multi-Repo (Future)
```bash
npm run test:codechange "update API and frontend" --app all
# Should create worktrees for multiple repos
```

### Scenario 4: Error Recovery
```bash
# Start daemon, send request
# Kill daemon mid-execution
# Restart daemon
# Check if session can be recovered
```

---

## Running Tests

```bash
# All tests
npm run test

# Watch mode (re-runs on file change)
npm run test:watch

# With coverage report
npm run test:coverage

# Only integration tests (requires NATS)
npm run test:integration

# Specific test file
npm run test -- plan-parser
```
