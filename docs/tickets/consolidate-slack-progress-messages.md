# Consolidate Slack Progress Updates into Single Updating Message

**Status:** Backlogged
**Created:** 2026-01-06

## Problem
Currently, each `text` chunk from Claude is posted as a **new Slack message**. This floods the thread with many messages during an investigation.

**Desired behavior:** A single "progress" message that continuously updates with Claude's output, then a final message with the complete result.

## Root Cause
In `/Users/mleung/dev/agent0/src/slack/app.ts`:
- `chunkType === 'status'` → Updates existing message via `chat.update` (lines 1071-1075)
- `chunkType === 'text'` → Posts NEW message via `chat.postMessage` (lines 1083-1087)

Claude CLI streams many `text` chunks, each becoming a new Slack message.

## Solution
Modify the Slack bot to **accumulate text chunks and update a single progress message**, then post the final result as a separate message when complete.

## Files to Modify
- `/Users/mleung/dev/agent0/src/slack/app.ts`

## Implementation Steps

### 1. Add new fields to `InvestigationInfo` interface (~line 50)
```typescript
interface InvestigationInfo {
  // ... existing fields ...
  progressMessageTs?: string;  // Track the progress update message
  textBuffer?: string;         // Accumulate text chunks
}
```

### 2. Create progress message when investigation starts (~line 585)
After posting the initial status message, post a progress message that will be updated:
```typescript
const progressResult = await this.app.client.chat.postMessage({
  channel,
  thread_ts: threadParentTs,
  text: ':brain: _Thinking..._',
});
// Store progressMessageTs in InvestigationInfo
```

### 3. Modify text chunk handling (~lines 1080-1107)
Replace posting new messages with updating the progress message:
```typescript
} else if (chunkType === 'text' && chunk && chunk.trim()) {
  // Accumulate text in buffer
  const currentBuffer = info.textBuffer || '';
  const newBuffer = currentBuffer + chunk;

  // Update progress message with latest content (truncate if needed)
  if (info.progressMessageTs) {
    const displayText = newBuffer.length > 3800
      ? '...' + newBuffer.slice(-3800)  // Show last ~3800 chars
      : newBuffer;

    await this.app.client.chat.update({
      channel: info.channel,
      ts: info.progressMessageTs,
      text: displayText,
    });
  }

  // Store updated buffer
  const updatedInfo = { ...info, textBuffer: newBuffer };
  this.activeInvestigations.set(response.id, updatedInfo);
}
```

### 4. Modify completion handling (~lines 1040-1066)
When complete, post the final full result and clean up progress message:
```typescript
if (response.isComplete) {
  // Post final complete result as new message
  const finalResult = info.textBuffer || chunk || 'Investigation complete';
  await this.app.client.chat.postMessage({
    channel: info.channel,
    thread_ts: info.threadTs,
    text: finalResult,
  });

  // Update progress message to show completion
  if (info.progressMessageTs) {
    await this.app.client.chat.update({
      channel: info.channel,
      ts: info.progressMessageTs,
      text: ':white_check_mark: _Investigation complete_',
    });
  }

  // Clear buffer and mark complete
  // ... existing completion logic ...
}
```

### 5. Rate limit updates (optional optimization)
To avoid hitting Slack API rate limits, throttle updates:
```typescript
// Only update every 500ms or when buffer grows significantly
const lastUpdate = info.lastProgressUpdate || 0;
const now = Date.now();
if (now - lastUpdate > 500 || newBuffer.length - (info.lastBufferLength || 0) > 500) {
  // Update message...
  updatedInfo.lastProgressUpdate = now;
  updatedInfo.lastBufferLength = newBuffer.length;
}
```

## Expected Behavior After Fix
1. User sends query
2. Bot posts: `:mag: Starting investigation...`
3. Bot posts: `:hourglass_flowing_sand: Working...` (status message)
4. Bot posts: `:brain: Thinking...` (progress message - this gets updated)
5. Progress message continuously updates with Claude's streaming output
6. When complete: Progress message -> `:white_check_mark: Investigation complete`
7. Final full result posted as new message
