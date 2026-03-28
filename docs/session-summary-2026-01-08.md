# Agent0 Session Summary - January 8, 2026

## Overview

This session focused on enabling coding agents to make actual code changes (Edit/Write tools) and fixing various bugs in the agent0 Slack bot workflow.

## Features Implemented

### 1. Coding Agent with Edit/Write Tools

**Problem**: The coding agent (child agent) used `startInvestigation()` which had `--disallowedTools 'Edit,Write'`, preventing any code changes.

**Solution**:
- Added `enableEditing` parameter to `startInvestigation()` in `/src/daemon/claude-runner.ts`
- Split `buildSystemPrompt()` to have different prompts for investigation vs coding modes
- Coding agents now get a prompt encouraging Edit/Write usage and PR creation

```typescript
// Investigation mode: READ-ONLY
// Coding mode: Encourages Edit/Write and PR creation
```

### 2. Stream Coding Agent Output to #agent0-coding

**Implementation**:
- Added `ChildAgentResponseChunk` type to `/src/nats/types.ts`
- Added NATS topics for child agent responses in `/src/nats/topics.ts`
- Updated `spawnChildAgent()` in `/src/daemon/index.ts` to publish chunks via NATS
- Updated Slack bot to subscribe to child agent responses and stream to #agent0-coding
- Added `AGENT0_CODING_CHANNEL_ID` env var (C0A6SQE3RBM)

### 3. Always Show Code Change Button

**Problem**: LLM guard was returning `proposingFix=false` even when Claude proposed fixes.

**Solution**: Simplified to always show the "Create code change plan" button after investigation completes, removing dependency on unreliable LLM classification.

## Bug Fixes

### 1. Plans Repo PR Not Created (Session 833da86e)

**Problem**: `gh pr create --json url,number` doesn't work - the `--json` flag isn't supported.

**Fix** in `/src/plans/writer.ts`:
```typescript
// Create PR and parse URL directly
const prUrl = execSync(`gh pr create --title "..." --body "..."`, {...}).trim();
const prNumberMatch = prUrl.match(/\/pull\/(\d+)/);
const prNumber = prNumberMatch ? parseInt(prNumberMatch[1], 10) : undefined;
```

### 2. Coding Agent Made No Changes (Session 833da86e)

**Problem**: System prompt said "READ-ONLY" even with `enableEditing=true`.

**Fix**: Split `buildSystemPrompt()` to use completely different prompts based on `enableEditing` flag.

### 3. Duplicate Messages in #agent0-coding

**Problem**: Race condition where multiple chunks arrived before thread was created, causing duplicate thread creation.

**Fix** in `/src/slack/app.ts`:
```typescript
private childAgentThreadsCreating: Set<string> = new Set();
// Check set before creating thread, add to set during creation
```

### 4. Duplicate "Create Code Change Plan" Button (Session 1768787b)

**Problem**: Daemon sends completion event twice.

**Fix** in `/src/slack/app.ts`:
```typescript
if (currentInfo.codeChangeButtonPosted) {
  console.log(`[Slack] Skipping duplicate completion for ${response.id}`);
  return;
}
```

### 5. "Investigation Session Not Found" Error (Sessions 1768787b, e7908b49)

**Problem**: Bot restart loses in-memory state.

**Fix** in `/src/slack/app.ts`:
```typescript
if (!info) {
  console.log(`[Slack] Investigation ${investigationId} not found in memory, trying state file...`);
  this.loadState();
  info = this.activeInvestigations.get(investigationId);
}
```

## Files Modified

| File | Changes |
|------|---------|
| `/src/daemon/claude-runner.ts` | Split system prompt for investigation vs coding modes |
| `/src/daemon/index.ts` | Coding agent with enableEditing and chunk publishing |
| `/src/nats/types.ts` | Added `ChildAgentResponseChunk` type |
| `/src/nats/topics.ts` | Added child agent response topics |
| `/src/plans/writer.ts` | Fixed `gh pr create` command, made PR number optional |
| `/src/slack/app.ts` | Streaming to #agent0-coding, race condition prevention, duplicate button prevention, state file reload |
| `/src/guard/index.ts` | Added keyword fallback for fix detection (later made unnecessary) |

## Commits Made

1. `feat: Enable coding agent with Edit/Write tools and stream output to #agent0-coding`
2. `docs: Update README with coding agent streaming to #agent0-coding`
3. `fix: Add keyword fallback for fix proposal detection`
4. `refactor: Always show code change button after investigation`
5. `fix: Coding agent system prompt and PR creation fixes`
6. `fix: Duplicate code change button and investigation not found errors`

## Sessions Debugged

| Session ID | Issues |
|------------|--------|
| 828e889d | No code change button appeared |
| 833da86e | PR not created, coding agent made no changes, duplicate messages |
| 1768787b | "Investigation not found" error, duplicate button |
| e7908b49 | "Investigation not found" error (bot not running latest code) |

## Pending

- Restart Slack bot to pick up latest fixes:
  ```bash
  pkill -f "BOT_ID=bot2"; sleep 2; npm run dev:slack:bot2 > /tmp/slack-bot2.log 2>&1 &
  ```

## Architecture Notes

### NATS Messaging Flow
```
Slack Bot → NATS → Daemon (investigation)
Daemon → NATS → Slack Bot (response chunks)
Daemon → NATS → Slack Bot (child agent chunks → #agent0-coding)
```

### Code Change Workflow
1. User clicks "Create code change plan" button
2. Bot creates Linear ticket and plans repo PR
3. Coding agent spawns in git worktree with Edit/Write enabled
4. Agent makes changes and creates PR
5. Output streams to #agent0-coding with link in original thread
