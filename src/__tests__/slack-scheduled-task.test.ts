import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Scheduled Task Completion Tests
 *
 * Validates the scheduled task root-message-update logic from src/slack/app.ts.
 * Reproduces the production bug where daily-fraud-sweep failed with msg_too_long
 * due to double-formatting and missing fallback.
 *
 * Key behaviors under test:
 * 1. Raw chunks are stored in textBuffer/lastTextChunk (not formatted)
 * 2. Formatting is applied once at completion time
 * 3. Root message is truncated to fit chat.update limit (4000 bytes, not chars)
 * 4. Overflow text is posted as thread replies
 * 5. If chat.update fails, result falls back to thread posting
 */

interface InvestigationInfo {
  channel: string;
  threadTs: string;
  shortId: string;
  textBuffer?: string;
  lastTextChunk?: string;
  lastStatus?: string;
  result?: string;
  completedAt?: string;
  codeChangeButtonPosted?: boolean;
  isPlanCreation?: boolean;
  isFollowup?: boolean;
  isScheduledTask?: boolean;
  scheduledTaskName?: string;
  scheduledTaskResultDisplay?: 'root' | 'thread';
  statusMessageTs?: string;
  progressMessageTs?: string;
  prompt?: string;
  proposedFix?: string;
  planningState?: string;
}

interface InvestigationResponseChunk {
  id: string;
  botId: string;
  chunk: string;
  chunkType?: 'text' | 'status' | 'error';
  chunkIndex: number;
  isComplete: boolean;
  timestamp: string;
}

interface SlackCallLog {
  method: 'chat.update' | 'chat.postMessage' | 'chat.delete';
  channel: string;
  ts?: string;
  thread_ts?: string;
  text: string;
}

/**
 * Simulates the full response chunk handler from app.ts (lines ~2850-3210),
 * including the scheduled task completion path with root message update,
 * truncation, overflow threading, and fallback.
 */
async function processResponseChunk(
  response: InvestigationResponseChunk,
  activeInvestigations: Map<string, InvestigationInfo>,
  options: {
    processOutputForSlack: (output: string) => string;
    chatUpdate: (channel: string, ts: string, text: string) => Promise<void>;
    chatPostMessage: (channel: string, threadTs: string, text: string) => Promise<void>;
    chatDelete: (channel: string, ts: string) => Promise<void>;
  }
): Promise<InvestigationInfo | null> {
  const info = activeInvestigations.get(response.id);
  if (!info) return null;

  let chunk = typeof response.chunk === 'string' ? response.chunk : '';
  const rawChunk = chunk;
  const chunkType = response.chunkType || 'text';

  try {
    if (chunk && chunkType === 'text') {
      chunk = options.processOutputForSlack(chunk);
    }

    if (response.isComplete) {
      const currentInfo = activeInvestigations.get(response.id) || info;
      let scheduledTaskFallbackToThread = false;

      if (currentInfo.codeChangeButtonPosted) return currentInfo;

      const finalResult = currentInfo.lastTextChunk || chunk || '';
      const fullBuffer = currentInfo.textBuffer || rawChunk || '';

      // Update status message to show completion
      if (currentInfo.statusMessageTs) {
        let statusText: string;
        if (currentInfo.isFollowup) {
          statusText = `:white_check_mark: Followup complete`;
        } else if (currentInfo.isScheduledTask) {
          const resultMode = currentInfo.scheduledTaskResultDisplay || 'root';

          if (resultMode === 'thread') {
            statusText = `:white_check_mark: *Scheduled task: ${currentInfo.scheduledTaskName}* completed\n*Session:* \`${currentInfo.shortId}\``;
            scheduledTaskFallbackToThread = true;
          } else {
            const formattedResult = finalResult ? options.processOutputForSlack(finalResult) : '';
            const slackByteLimit = 4000;
            const footer = `\n\n_Session:_ \`${currentInfo.shortId}\``;
            const header = `:white_check_mark: *Scheduled task: ${currentInfo.scheduledTaskName}*\n\n`;
            const continued = `\n\n_(continued in thread)_`;
            const fullBytes = Buffer.byteLength(header + formattedResult + footer, 'utf-8');
            const needsTruncation = fullBytes > slackByteLimit;

            let trimmedResult = formattedResult;
            if (needsTruncation) {
              while (Buffer.byteLength(header + trimmedResult + continued + footer, 'utf-8') > slackByteLimit && trimmedResult.length > 0) {
                const currentBytes = Buffer.byteLength(header + trimmedResult + continued + footer, 'utf-8');
                const excess = currentBytes - slackByteLimit;
                const charsToRemove = Math.max(1, Math.ceil(excess / 3));
                trimmedResult = formattedResult.substring(0, trimmedResult.length - charsToRemove);
              }
            }

            try {
              if (!needsTruncation) {
                statusText = header + formattedResult + footer;
              } else {
                statusText = header + trimmedResult + continued + footer;
                const remainder = formattedResult.substring(trimmedResult.length);
                const chunkSize = 3500;
                for (let i = 0; i < remainder.length; i += chunkSize) {
                  await options.chatPostMessage(
                    currentInfo.channel,
                    currentInfo.threadTs,
                    remainder.substring(i, i + chunkSize),
                  );
                }
              }

              await options.chatUpdate(currentInfo.channel, currentInfo.statusMessageTs, statusText);
            } catch (rootUpdateErr) {
              statusText = header + footer;
              scheduledTaskFallbackToThread = true;
            }
          }
        } else {
          statusText = `:white_check_mark: Investigation complete\n*Session:* \`${currentInfo.shortId}\``;
        }

        if (!currentInfo.isScheduledTask || scheduledTaskFallbackToThread) {
          await options.chatUpdate(currentInfo.channel, currentInfo.statusMessageTs, statusText!);
        }
      }

      // Delete progress message
      if (currentInfo.progressMessageTs) {
        try {
          await options.chatDelete(currentInfo.channel, currentInfo.progressMessageTs);
        } catch (_e) {
          // Ignore
        }
      }

      // Post final result — skip for scheduled tasks unless fallback
      if (finalResult && finalResult.trim() && !currentInfo.isPlanCreation && (!currentInfo.isScheduledTask || scheduledTaskFallbackToThread)) {
        const formattedResult = options.processOutputForSlack(finalResult);
        await options.chatPostMessage(currentInfo.channel, currentInfo.threadTs, formattedResult);
      }

      const updatedInfo: InvestigationInfo = {
        ...currentInfo,
        completedAt: new Date().toISOString(),
        result: fullBuffer || undefined,
        textBuffer: undefined,
        lastTextChunk: undefined,
        lastStatus: undefined,
        codeChangeButtonPosted: true,
      };
      activeInvestigations.set(response.id, updatedInfo);
      return updatedInfo;
    } else if (chunkType === 'text' && chunk && chunk.trim()) {
      // Store RAW chunks (rawChunk), not formatted — matches the fix
      const currentBuffer = info.textBuffer || '';
      const newBuffer = currentBuffer + rawChunk;

      // Progress message update uses formatted chunk (for display)
      if (info.progressMessageTs) {
        const displayText = chunk.length > 3800
          ? chunk.slice(0, 3800) + '...'
          : chunk;
        try {
          await options.chatUpdate(info.channel, info.progressMessageTs, displayText);
        } catch (_e) {
          // Ignore progress update failures
        }
      }

      const updatedInfo = { ...info, textBuffer: newBuffer, lastTextChunk: rawChunk };
      activeInvestigations.set(response.id, updatedInfo);
      return updatedInfo;
    }
  } catch (err) {
    console.error('[Test] Handler error:', err);
  }

  return info;
}

// Generate large text similar to fraud sweep output
function generateLargeReport(targetLength: number): string {
  const sections = [
    '# 24-Hour Fraud Sweep Report\n\n',
    '## CRITICAL: Auto-Ban Disabled\n',
    'The `block_fraudulent_users` feature flag is OFF. SEON DECLINE verdicts are being ignored.\n\n',
    '## Active Multi-Account Clusters\n\n',
  ];

  let text = sections.join('');

  let clusterNum = 1;
  while (text.length < targetLength) {
    text += `### Cluster ${clusterNum}: Device abc${clusterNum}... — ${10 + clusterNum} accounts\n`;
    text += `- ALL unbanned, no soft bans\n`;
    text += `- Created in batches between Jan and Mar 2026\n`;
    text += `- Pattern: bursts of ~10 accounts per session\n`;
    text += `- Only $${(clusterNum * 9.9).toFixed(2)} in orders (30 days)\n`;
    text += `- ACTIONABLE: Ban the cluster\n\n`;
    clusterNum++;
  }

  return text.substring(0, targetLength);
}

describe('Scheduled task completion', () => {
  let activeInvestigations: Map<string, InvestigationInfo>;
  let slackCalls: SlackCallLog[];
  const SESSION_ID = 'sched-test-001';

  const defaultOptions = () => ({
    processOutputForSlack: (s: string) => s.replace(/\*\*([^*]+)\*\*/g, '*$1*'),
    chatUpdate: vi.fn(async (channel: string, ts: string, text: string) => {
      slackCalls.push({ method: 'chat.update', channel, ts, text });
    }),
    chatPostMessage: vi.fn(async (channel: string, thread_ts: string, text: string) => {
      slackCalls.push({ method: 'chat.postMessage', channel, thread_ts, text });
    }),
    chatDelete: vi.fn(async (channel: string, ts: string) => {
      slackCalls.push({ method: 'chat.delete', channel, ts, text: '' });
    }),
  });

  beforeEach(() => {
    activeInvestigations = new Map();
    slackCalls = [];
    activeInvestigations.set(SESSION_ID, {
      channel: 'C0ALETZ5MNF',
      threadTs: '1773579600.164409',
      shortId: 'sched001',
      statusMessageTs: '1773579600.164409',
      progressMessageTs: '1773579600.164500',
      isScheduledTask: true,
      scheduledTaskName: 'daily-fraud-sweep',
      prompt: 'Run the fraud sweep',
    });
  });

  it('stores raw chunks, not formatted, preventing double-formatting', async () => {
    const opts = defaultOptions();
    const rawText = '**Bold heading** with `code` and more **bold**';

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: rawText,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    const info = activeInvestigations.get(SESSION_ID)!;
    // Must store raw, not formatted
    expect(info.lastTextChunk).toBe(rawText);
    expect(info.textBuffer).toBe(rawText);
    // Formatted version would have single asterisks
    expect(info.lastTextChunk).toContain('**Bold heading**');
    expect(info.lastTextChunk).not.toBe('*Bold heading* with `code` and more *bold*');
  });

  it('formats once at completion time for scheduled tasks', async () => {
    const opts = defaultOptions();
    const formatSpy = vi.fn(opts.processOutputForSlack);
    opts.processOutputForSlack = formatSpy;

    const rawText = 'Short result for **fraud sweep**';

    // Streaming chunk
    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: rawText,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    // Completion — formatter is called once for the chunk, then once for the
    // scheduled task root message (on the raw lastTextChunk)
    formatSpy.mockClear();
    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: rawText,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    // Should be called exactly twice in the isComplete handler:
    // 1. Format the incoming chunk (line 2860)
    // 2. Format finalResult for the root message (line 2892)
    // It should NOT be called a third time since we skip thread posting for scheduled tasks
    expect(formatSpy).toHaveBeenCalledTimes(2);
  });

  it('updates root message with result for small output', async () => {
    const opts = defaultOptions();
    const shortResult = 'No fraud found in the last 24 hours. All clear.';

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: shortResult,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: shortResult,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    const rootUpdate = slackCalls.find(
      c => c.method === 'chat.update' && c.ts === '1773579600.164409' &&
           c.text.includes('Scheduled task: daily-fraud-sweep')
    );
    expect(rootUpdate).toBeDefined();
    expect(rootUpdate!.text).toContain(':white_check_mark:');
    expect(rootUpdate!.text).toContain(shortResult);
    expect(rootUpdate!.text).toContain('_Session:_ `sched001`');

    // No thread overflow for short messages
    const threadPosts = slackCalls.filter(
      c => c.method === 'chat.postMessage' && c.thread_ts === '1773579600.164409'
    );
    expect(threadPosts.length).toBe(0);
  });

  it('truncates large output and posts overflow to thread', async () => {
    const opts = defaultOptions();
    const largeResult = generateLargeReport(5000);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: largeResult,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: largeResult,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    // Root message should contain truncated result + "continued in thread"
    const rootUpdate = slackCalls.find(
      c => c.method === 'chat.update' && c.ts === '1773579600.164409' &&
           c.text.includes('Scheduled task')
    );
    expect(rootUpdate).toBeDefined();
    expect(rootUpdate!.text).toContain('_(continued in thread)_');
    expect(Buffer.byteLength(rootUpdate!.text, 'utf-8')).toBeLessThanOrEqual(4000);

    // Overflow should be posted to thread
    const threadPosts = slackCalls.filter(
      c => c.method === 'chat.postMessage' && c.thread_ts === '1773579600.164409'
    );
    expect(threadPosts.length).toBeGreaterThan(0);

    // No separate final-result thread post (scheduled task puts result in root)
    const finalResultPost = slackCalls.filter(
      c => c.method === 'chat.postMessage' && c.text === opts.processOutputForSlack(largeResult)
    );
    expect(finalResultPost.length).toBe(0);
  });

  it('truncates Unicode-heavy text by byte length, not char length', async () => {
    const opts = defaultOptions();
    // Build text with Unicode box-drawing chars (3 bytes each) and emoji (4 bytes each)
    // 2000 chars of ASCII + 1000 box-drawing chars (─ U+2500) = 3000 chars but 5000 bytes
    const asciiPart = 'A'.repeat(2000);
    const unicodePart = '─'.repeat(1000); // 3 bytes each = 3000 bytes
    const unicodeResult = asciiPart + unicodePart;

    expect(unicodeResult.length).toBe(3000); // chars
    expect(Buffer.byteLength(unicodeResult, 'utf-8')).toBe(5000); // bytes

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: unicodeResult,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: unicodeResult,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    const rootUpdate = slackCalls.find(
      c => c.method === 'chat.update' && c.ts === '1773579600.164409' &&
           c.text.includes('Scheduled task')
    );
    expect(rootUpdate).toBeDefined();
    // With char-based truncation this would pass (3000 chars < 4000) but bytes would blow up (5000 > 4000)
    // With byte-based truncation it should be properly truncated
    expect(Buffer.byteLength(rootUpdate!.text, 'utf-8')).toBeLessThanOrEqual(4000);
    expect(rootUpdate!.text).toContain('_(continued in thread)_');

    const threadPosts = slackCalls.filter(
      c => c.method === 'chat.postMessage' && c.thread_ts === '1773579600.164409'
    );
    expect(threadPosts.length).toBeGreaterThan(0);
  });

  it('falls back to thread posting when chat.update fails with msg_too_long', async () => {
    const opts = defaultOptions();
    const largeResult = generateLargeReport(5000);

    // Make chat.update fail (simulating Slack's msg_too_long)
    opts.chatUpdate = vi.fn(async (channel: string, ts: string, text: string) => {
      slackCalls.push({ method: 'chat.update', channel, ts, text });
      if (text.length > 100) {
        throw new Error('msg_too_long');
      }
    });

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: largeResult,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: largeResult,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    // Root message should be updated with short header (fallback)
    const rootUpdates = slackCalls.filter(
      c => c.method === 'chat.update' && c.ts === '1773579600.164409'
    );
    const fallbackUpdate = rootUpdates.find(c =>
      c.text.includes('Scheduled task: daily-fraud-sweep') &&
      c.text.includes('_Session:_') &&
      !c.text.includes('Cluster')
    );
    expect(fallbackUpdate).toBeDefined();

    // Full result should be posted as thread message (fallback path)
    const threadPosts = slackCalls.filter(
      c => c.method === 'chat.postMessage' && c.thread_ts === '1773579600.164409' &&
           c.text.includes('Fraud Sweep')
    );
    expect(threadPosts.length).toBeGreaterThan(0);
  });

  it('reproduces the original bug: double-formatting causes msg_too_long', async () => {
    // This test shows what USED to happen before the fix:
    // formatted text stored in lastTextChunk → formatted again → text blows up

    const rawText = generateLargeReport(3000);
    let formatCallCount = 0;

    // Formatter that expands text ~20% each time (simulating table conversion)
    const expandingFormatter = (s: string) => {
      formatCallCount++;
      return s.replace(/accounts/g, 'accounts (all unbanned, active)');
    };

    const opts = {
      ...defaultOptions(),
      processOutputForSlack: expandingFormatter,
    };

    // Stream chunk — with the fix, rawChunk (not formatted) is stored
    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: rawText,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    const info = activeInvestigations.get(SESSION_ID)!;
    // Verify raw is stored, not expanded
    expect(info.lastTextChunk).toBe(rawText);
    expect(info.lastTextChunk).toContain('accounts');
    expect(info.lastTextChunk).not.toContain('accounts (all unbanned, active)');

    // Completion — formatter applied once to raw text
    formatCallCount = 0;
    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: rawText,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    // The completion handler calls formatter on:
    // 1. The incoming chunk (line 2860)
    // 2. The finalResult (lastTextChunk = raw) for the root message
    // With the old bug, #2 would format already-formatted text
    expect(formatCallCount).toBe(2);

    const rootUpdate = slackCalls.find(
      c => c.method === 'chat.update' && c.text.includes('Scheduled task')
    );
    expect(rootUpdate).toBeDefined();
    // Root message should contain single-formatted text, not double
    expect(rootUpdate!.text).toContain('accounts (all unbanned, active)');
    // If double-formatted, it would contain 'accounts (all unbanned, active) (all unbanned, active)'
    expect(rootUpdate!.text).not.toContain('(all unbanned, active) (all unbanned, active)');
  });

  it('deletes progress message on completion', async () => {
    const opts = defaultOptions();

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: 'result',
      chunkType: 'text', chunkIndex: 0, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    const deleteCall = slackCalls.find(
      c => c.method === 'chat.delete' && c.ts === '1773579600.164500'
    );
    expect(deleteCall).toBeDefined();
  });

  it('regular investigation still posts result to thread', async () => {
    // Override to be a regular investigation (not scheduled)
    activeInvestigations.set(SESSION_ID, {
      channel: 'C0A716WB8MP',
      threadTs: '1700000000.000100',
      shortId: 'reg12345',
      statusMessageTs: '1700000000.000100',
      isScheduledTask: false,
    });

    const opts = defaultOptions();
    const result = 'Found the bug in auth module.';

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: result,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: result,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    // Root message should show short completion status
    const rootUpdate = slackCalls.find(
      c => c.method === 'chat.update' && c.text.includes('Investigation complete')
    );
    expect(rootUpdate).toBeDefined();
    expect(rootUpdate!.text).not.toContain(result);

    // Result posted as thread message
    const threadPost = slackCalls.find(
      c => c.method === 'chat.postMessage' && c.text.includes(result)
    );
    expect(threadPost).toBeDefined();
  });

  it('resultDisplay=thread posts short status in root, full result in thread', async () => {
    activeInvestigations.set(SESSION_ID, {
      channel: 'C0ALETZ5MNF',
      threadTs: '1773579600.164409',
      shortId: 'sched001',
      statusMessageTs: '1773579600.164409',
      progressMessageTs: '1773579600.164500',
      isScheduledTask: true,
      scheduledTaskName: 'daily-fraud-sweep',
      scheduledTaskResultDisplay: 'thread',
      prompt: 'Run the fraud sweep',
    });

    const opts = defaultOptions();
    const largeResult = generateLargeReport(5000);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: largeResult,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: largeResult,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    // Root message should be a short status (no report content)
    const rootUpdate = slackCalls.find(
      c => c.method === 'chat.update' && c.ts === '1773579600.164409' &&
           c.text.includes('completed')
    );
    expect(rootUpdate).toBeDefined();
    expect(rootUpdate!.text).toContain('Scheduled task: daily-fraud-sweep');
    expect(rootUpdate!.text).toContain('completed');
    expect(rootUpdate!.text).toContain('Session:');
    expect(rootUpdate!.text).not.toContain('Fraud Sweep Report');
    expect(rootUpdate!.text).not.toContain('_(continued in thread)_');

    // Full result posted as a thread reply
    const threadPost = slackCalls.find(
      c => c.method === 'chat.postMessage' && c.thread_ts === '1773579600.164409' &&
           c.text.includes('Fraud Sweep Report')
    );
    expect(threadPost).toBeDefined();
  });

  it('resultDisplay=thread works for short output too', async () => {
    activeInvestigations.set(SESSION_ID, {
      channel: 'C0ALETZ5MNF',
      threadTs: '1773579600.164409',
      shortId: 'sched001',
      statusMessageTs: '1773579600.164409',
      progressMessageTs: '1773579600.164500',
      isScheduledTask: true,
      scheduledTaskName: 'health-check',
      scheduledTaskResultDisplay: 'thread',
      prompt: 'Check system health',
    });

    const opts = defaultOptions();
    const shortResult = 'All systems healthy. No issues found.';

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: shortResult,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: shortResult,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    // Root: short status only
    const rootUpdate = slackCalls.find(
      c => c.method === 'chat.update' && c.ts === '1773579600.164409'
    );
    expect(rootUpdate).toBeDefined();
    expect(rootUpdate!.text).toContain('health-check');
    expect(rootUpdate!.text).toContain('completed');
    expect(rootUpdate!.text).not.toContain('All systems healthy');

    // Thread: full result
    const threadPost = slackCalls.find(
      c => c.method === 'chat.postMessage' && c.text.includes('All systems healthy')
    );
    expect(threadPost).toBeDefined();
  });

  it('resultDisplay=root (default) still puts result in root message', async () => {
    // Default setup already has no resultDisplay set (defaults to root)
    const opts = defaultOptions();
    const shortResult = 'All clear, no fraud detected.';

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: shortResult,
      chunkType: 'text', chunkIndex: 0, isComplete: false,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    await processResponseChunk({
      id: SESSION_ID, botId: '', chunk: shortResult,
      chunkType: 'text', chunkIndex: 1, isComplete: true,
      timestamp: new Date().toISOString(),
    }, activeInvestigations, opts);

    // Root should contain the actual result
    const rootUpdate = slackCalls.find(
      c => c.method === 'chat.update' && c.ts === '1773579600.164409' &&
           c.text.includes('All clear')
    );
    expect(rootUpdate).toBeDefined();

    // No thread post for the result (it's in the root)
    const threadPost = slackCalls.find(
      c => c.method === 'chat.postMessage' && c.text.includes('All clear')
    );
    expect(threadPost).toBeUndefined();
  });
});
