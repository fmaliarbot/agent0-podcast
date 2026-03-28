# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build and Development Commands

```bash
# Development
npm run dev:daemon         # Start investigation daemon
npm run dev:slack          # Start primary Slack bot
npm run dev:slack:bot2     # Start secondary Slack bot (BOT_ID=bot2)

# Build
npm run build              # TypeScript compilation to dist/

# Testing
npm run test                        # Run unit tests (excludes integration)
npm run test:watch                  # Watch mode
npx vitest src/__tests__/plan-parser.test.ts  # Run single test file

# Integration tests (requires Claude CLI + CLAUDE_CODE_OAUTH_TOKEN)
npm run test:integration            # Run Claude CLI integration tests

# CLI testing (requires daemon running)
npm run test:investigate "why are checkouts slow"
npm run test:codechange "fix the auth bug"

# Lint & Format
npm run lint               # ESLint
npm run format             # Prettier

# Production
npm run daemon             # Run built daemon
npm run slack              # Run built Slack bot
```

## Docker Development

**CRITICAL: ALWAYS use `./scripts/docker-start.sh` to start/restart services. NEVER use `docker-compose up/restart` directly.**

The script decrypts secrets, compiles TypeScript, and properly rebuilds containers. Using docker-compose directly will skip these steps and cause issues.

```bash
# ALWAYS USE THIS SCRIPT:
./scripts/docker-start.sh -d      # Start/restart all services (decrypts secrets, builds, starts)

# Viewing logs (these are fine):
docker-compose logs -f daemon     # Watch daemon logs
docker-compose logs --tail=50 slack-bot1 daemon  # Recent logs from multiple services

# Enter container to run commands (this is fine):
docker-compose exec daemon bash -l

# Run live-api tests inside container
docker-compose exec daemon bash -l -c 'cd /repos/live-api && eval "$(direnv export bash)" && MIX_ENV=test mix test test/zero/timestamp_test.exs'
```

The daemon container uses `network_mode: service:dind` so `localhost` reaches the test databases (PostgreSQL, MySQL, Redis) running in Docker-in-Docker.

## Architecture Overview

Agent0 is a Claude-powered production investigation bot that connects Slack to Claude CLI sessions running on an EC2 instance.

### Message Flow

```
Slack Bot → Classification (Ollama) → NATS → Daemon → SecurityGuard (Ollama) → Claude CLI
```

1. **Slack Bot** (`src/slack/app.ts`) receives mentions, validates user authorization
2. **ClassificationService** classifies query type and user intent for UX decisions
3. **NATS messaging** routes requests between components
4. **Daemon** (`src/daemon/index.ts`) validates inputs via **SecurityGuard** before Claude
5. **SecurityGuard** blocks prompt injection using regex + local LLM (llama3.2:3b)

### Session Modes

Sessions progress: `investigating` → `planning` → `coding`

- **Investigation Mode**: Read-only, runs at `/repos` level (shared directory), Claude session isolated via `--session-id` flag
- **Coding Mode**: Creates isolated git worktrees in `/repos/sessions/`, Edit/Write tools enabled

### Key Components

| Module | Path | Purpose |
|--------|------|---------|
| Daemon entry | `src/daemon/index.ts` | NATS subscriptions, request routing |
| Claude Runner | `src/daemon/claude-runner.ts` | Spawns Claude CLI processes with session isolation |
| Session Lookup | `src/daemon/session-lookup.ts` | Finds sessions by scanning `.agent0.json` metadata files |
| Code Change Coordinator | `src/daemon/code-change-coordinator.ts` | Orchestrates multi-repo changes with Linear integration |
| Worktree Manager | `src/daemon/multi-repo-worktree-manager.ts` | Git worktree creation with sibling repo symlinks |
| Guard Service | `src/guard/` | Split into SecurityGuard (daemon), ClassificationService (Slack), SlackFormatter |
| Plans Writer | `src/plans/writer.ts` | Writes implementation plans to @plans repo |

### NATS Topics

- `agent0.investigation.request` - New investigations
- `agent0.investigation.{id}.response` - Streaming response chunks
- `agent0.investigation.{id}.complete` - Completion signal
- `agent0.codechange.request` - Code change requests
- `agent0.codechange.{id}.approval` - User approval/rejection

### Worktree/Session Naming Convention

- **Investigation metadata**: `investigation-{shortId}` (no git worktree, metadata only)
- **Plans worktree**: `plans-{shortId}`
- **Child agent worktree**: `{repo}-inv-{shortId}`

Example: `live-api-inv-abc12345`

All sessions created in `/repos/sessions/` with symlinks to sibling repos.

## Configuration

Key environment variables:
- `MAIN_REPO_PATH` - Path to main repo (live-api)
- `WORKTREE_BASE_PATH` - Base path for worktrees
- `CLAUDE_MODEL` - Model to use (opus/sonnet)
- `OLLAMA_URL` - Ollama server for guard LLM
- `LINEAR_API_KEY` - Linear integration for tickets
- `LINEAR_MOCK_MODE=true` - Skip real Linear API calls

## Templates

The `templates/` directory contains `.worktree.config.local` files for each supported repo and Claude skills. These are copied when creating worktrees.

## Integration Tests (CLI Runners)

Integration tests in `src/__tests__/runners/` validate the ClaudeRunner ↔ Claude CLI integration. These are **excluded from the regular test build** because they:
- Spawn actual Claude CLI processes
- Require authentication (CLAUDE_CODE_OAUTH_TOKEN)
- Take 1-3 minutes per test

### Running Integration Tests

```bash
# Set auth (use OAuth to avoid per-token charges)
export CLAUDE_CODE_OAUTH_TOKEN="your-token"

# Run all integration tests
npm run test:integration

# Or directly with vitest
npx vitest run --config vitest.integration.config.ts
```

### What Integration Tests Validate (Phase 1 Safety Net)

These tests validate ClaudeRunner behavior before refactoring to the multi-CLI architecture:

| Test | Validates |
|------|-----------|
| `spawns CLI and receives streamed response` | CLI spawning, bash wrapper, stream-json parsing |
| `can read files from working directory` | Read tool works, file access in worktree |
| `blocks Edit tool in investigation mode` | `--disallowedTools Edit,Write` enforced |
| `blocks Write tool in investigation mode` | `--disallowedTools Edit,Write` enforced |
| `can create files with Write tool when enableEditing=true` | Coding mode enables Write tool |
| `maintains context when resumed with sendFollowup` | `--resume` flag works, session persistence |
| `reports correct active session count` | `isRunning()` and `getActiveCount()` accurate |
| `can stop a running session` | `stop()` terminates process via SIGTERM |
| `handles multiple sessions in parallel` | Concurrent session isolation |
| `creates log file for session` | Log file creation at correct path |
| `returns session info via getSessionInfo` | Session metadata tracking |

### Why These Tests Matter for Phase 1

When refactoring ClaudeRunner to the extensible runner architecture, these tests ensure:
1. BaseRunner extraction preserves process spawning behavior
2. ClaudeRunner retains all CLI argument building
3. Stream-json parsing continues to work
4. Session management (start/stop/concurrent) unchanged
5. Tool permission handling intact

If all tests pass after Phase 1 refactor, the architecture change was successful.

## E2E Tests (Full Flow with Real LLMs)

E2E tests in `src/__tests__/e2e/` validate the complete code change flow against real Claude/Codex CLI agents. These tests:
- Require the daemon running in Docker
- Talk to real LLMs (Claude CLI, optionally Codex)
- Create real PRs in live-api repo
- Take 10-35+ minutes depending on multi-model settings

### Prerequisites

1. **Start the daemon** (from main agent0 repo):
   ```bash
   cd /Users/mleung/dev/agent0  # Main repo, not worktree
   ./scripts/docker-start.sh -d
   ```

2. **Verify daemon is running**:
   ```bash
   docker-compose logs --tail=20 daemon
   # Should see: [Daemon] Ready to receive requests
   ```

3. **Verify NATS is accessible**:
   ```bash
   # From the worktree
   cd /Users/mleung/dev/agent0-unified-session-id
   npx vitest run src/__tests__/nats-integration.test.ts
   # Should pass quickly (tests NATS pub/sub)
   ```

### Running E2E Tests

**IMPORTANT**: Set `TEST_NATS_URL` and `TEST_NATS_PORT` to connect to the real daemon (default port 4223 is for isolated testing).

```bash
# Run the full flow E2E test against real daemon
cd /Users/mleung/dev/agent0-unified-session-id
TEST_NATS_URL=nats://localhost:4222 TEST_NATS_PORT=4222 \
  npx vitest run src/__tests__/e2e/code-change.e2e.test.ts --reporter=verbose

# Run with multi-model enabled (Claude + Codex in parallel)
TEST_NATS_URL=nats://localhost:4222 TEST_NATS_PORT=4222 \
  MULTI_MODEL_ENABLED=true MULTI_MODEL_PROVIDERS=claude,codex \
  npx vitest run src/__tests__/e2e/code-change.e2e.test.ts --reporter=verbose
```

### Monitoring E2E Tests

The tests print progress to stdout. Key milestones:
1. `[E2E Full Flow] Connected to NATS` - Test connected
2. `[E2E Full Flow] Got planning status` - Daemon received request
3. `[E2E Full Flow] Got awaiting_approval status` - Claude created plan
4. `[E2E Full Flow] Got executing status` - User approved, agents spawning
5. `[E2E Full Flow] Got completed status` - All agents finished

Monitor daemon logs in parallel:
```bash
docker-compose logs -f daemon | grep -E "(Coordinator|Child agent|spawning|completed|PR)"
```

### Timeouts

| Stage | Timeout | Notes |
|-------|---------|-------|
| Planning | 3 min | Claude creates implementation plan |
| Awaiting approval | 3 min | Waiting for test to auto-approve |
| Executing → Completed | 35 min | With multi-model, both Claude AND Codex must finish |
| Overall test | 45 min | Total test timeout |

### Multi-Model Execution

When `MULTI_MODEL_ENABLED=true`:
- Both Claude and Codex agents spawn in parallel
- Each gets unique session ID and worktree
- Each creates its own PR independently
- Branch names include provider suffix to avoid collision (e.g., `-codex`)
- After both agents complete, shows "Implementation Comparison" with both PRs
- **Note**: Status stays at "executing" until user selects which implementation to keep
- For E2E testing with multi-model, the test validates up to "executing" status with both PRs created

**Multi-model E2E flow milestones:**
1. `planning` - Claude plans the implementation
2. `awaiting_approval` - User approves plan
3. `executing` - Both Claude and Codex agents spawn and work in parallel
4. Both agents create PRs (visible in daemon logs)
5. "All providers completed" - Both finished, showing comparison
6. User selects implementation (manual step in Slack, not auto-completed)

### Troubleshooting

| Issue | Solution |
|-------|----------|
| "Connection refused" | Daemon not running - run `./scripts/docker-start.sh -d` |
| Timeout at "planning" | Daemon may be busy or crashed - check `docker-compose logs daemon` |
| Timeout at "completed" | With multi-model, ensure both agents finish - check daemon logs for errors |
| "NATS disconnected" | Network issue - restart daemon |

### Cleanup

E2E tests create real PRs. The test attempts cleanup but if it fails:
```bash
# List recent PRs
gh pr list --repo fanatics-live/live-api --author @me --limit 10

# Close test PRs
gh pr close <PR_NUMBER> --repo fanatics-live/live-api
```
