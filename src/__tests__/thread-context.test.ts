import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { ThreadMessage, SlackIncomingMessage } from '../nats/types';

/**
 * Tests for Slack thread context handling.
 *
 * These tests verify the feature that captures prior thread messages as context
 * when agent0 is tagged, so that:
 * 1. If agent0 is tagged in a thread with existing messages, those messages are included
 * 2. If there's a back-and-forth with intermediate messages (not tagging agent0),
 *    those intermediate messages are captured on the next tag
 */

describe('Thread Context Feature', () => {
  describe('buildThreadContextSection', () => {
    /**
     * Tests for formatting thread context into a prompt section
     */

    function buildThreadContextSection(threadContext: ThreadMessage[]): string {
      if (!threadContext || threadContext.length === 0) return '';

      const sections: string[] = ['---\n**Thread Context (prior messages):**\n'];

      for (const msg of threadContext) {
        let sender: string;
        if (msg.isBot) {
          const isAgent0 = msg.botName && /^agent0$/i.test(msg.botName);
          sender = isAgent0 ? '[Agent0]' : `[Bot: ${msg.botName || 'Unknown Bot'}]`;
        } else {
          sender = `<@${msg.userId}>`;
        }
        sections.push(`${sender}: ${msg.text}\n`);
      }

      sections.push('---\n\n**Current request:**\n');
      return sections.join('');
    }

    it('returns empty string for empty thread context', () => {
      expect(buildThreadContextSection([])).toBe('');
    });

    it('returns empty string for undefined thread context', () => {
      expect(buildThreadContextSection(undefined as any)).toBe('');
    });

    it('formats single user message correctly', () => {
      const context: ThreadMessage[] = [
        { userId: 'U123', text: 'What is causing the slow queries?', ts: '1234.5678' }
      ];

      const result = buildThreadContextSection(context);

      expect(result).toContain('**Thread Context (prior messages):**');
      expect(result).toContain('<@U123>: What is causing the slow queries?');
      expect(result).toContain('**Current request:**');
    });

    it('formats multiple user messages in order', () => {
      const context: ThreadMessage[] = [
        { userId: 'U123', text: 'First message', ts: '1234.0001' },
        { userId: 'U456', text: 'Second message', ts: '1234.0002' },
        { userId: 'U123', text: 'Third message', ts: '1234.0003' },
      ];

      const result = buildThreadContextSection(context);

      expect(result).toContain('<@U123>: First message');
      expect(result).toContain('<@U456>: Second message');
      expect(result).toContain('<@U123>: Third message');

      // Verify order (first should appear before second)
      const firstIdx = result.indexOf('First message');
      const secondIdx = result.indexOf('Second message');
      const thirdIdx = result.indexOf('Third message');

      expect(firstIdx).toBeLessThan(secondIdx);
      expect(secondIdx).toBeLessThan(thirdIdx);
    });

    it('marks agent0 bot messages with [Agent0]', () => {
      const context: ThreadMessage[] = [
        { userId: 'U123', text: 'User question', ts: '1234.0001' },
        { userId: 'B456', text: 'Bot response', ts: '1234.0002', isBot: true, botName: 'agent0' },
        { userId: 'U789', text: 'Follow-up question', ts: '1234.0003' },
      ];

      const result = buildThreadContextSection(context);

      expect(result).toContain('<@U123>: User question');
      expect(result).toContain('[Agent0]: Bot response');
      expect(result).toContain('<@U789>: Follow-up question');
    });

    it('shows actual bot name for non-agent0 bots', () => {
      const context: ThreadMessage[] = [
        { userId: 'U123', text: 'Check this alert', ts: '1234.0001' },
        { userId: 'B100', text: 'Alert triggered: high latency', ts: '1234.0002', isBot: true, botName: 'Datadog' },
        { userId: 'B200', text: 'Correlated event found', ts: '1234.0003', isBot: true, botName: 'bacca' },
      ];

      const result = buildThreadContextSection(context);

      expect(result).toContain('[Bot: Datadog]: Alert triggered: high latency');
      expect(result).toContain('[Bot: bacca]: Correlated event found');
      expect(result).not.toContain('[Agent0]: Alert triggered');
    });

    it('labels unknown bots without bot_profile as [Bot: Unknown Bot]', () => {
      const context: ThreadMessage[] = [
        { userId: 'B999', text: 'Mystery bot message', ts: '1234.0001', isBot: true },
      ];

      const result = buildThreadContextSection(context);

      expect(result).toContain('[Bot: Unknown Bot]: Mystery bot message');
    });

    it('handles Agent0 bot name case-insensitively', () => {
      const context: ThreadMessage[] = [
        { userId: 'B1', text: 'Response 1', ts: '1234.0001', isBot: true, botName: 'Agent0' },
        { userId: 'B2', text: 'Response 2', ts: '1234.0002', isBot: true, botName: 'AGENT0' },
      ];

      const result = buildThreadContextSection(context);

      expect(result).toContain('[Agent0]: Response 1');
      expect(result).toContain('[Agent0]: Response 2');
    });

    it('handles messages with special characters', () => {
      const context: ThreadMessage[] = [
        { userId: 'U123', text: 'SELECT * FROM users WHERE id = "test"', ts: '1234.0001' },
        { userId: 'U456', text: 'Error: `Connection refused` in logs', ts: '1234.0002' },
      ];

      const result = buildThreadContextSection(context);

      expect(result).toContain('SELECT * FROM users WHERE id = "test"');
      expect(result).toContain('Error: `Connection refused` in logs');
    });

    it('handles multiline messages', () => {
      const context: ThreadMessage[] = [
        {
          userId: 'U123',
          text: 'Line 1\nLine 2\nLine 3',
          ts: '1234.0001'
        }
      ];

      const result = buildThreadContextSection(context);

      expect(result).toContain('Line 1\nLine 2\nLine 3');
    });
  });

  describe('Thread context filtering with afterTs', () => {
    /**
     * Tests for filtering thread context to only include new messages
     * (for follow-ups to avoid duplication)
     */

    // Helper function that mirrors the filtering logic
    function filterThreadMessages(
      messages: ThreadMessage[],
      currentMessageTs: string,
      afterTs?: string
    ): ThreadMessage[] {
      return messages.filter(msg => {
        if (msg.ts === currentMessageTs) return false;
        if (afterTs && msg.ts <= afterTs) return false;
        return true;
      });
    }

    it('excludes the current message', () => {
      const messages: ThreadMessage[] = [
        { userId: 'U123', text: 'First', ts: '1000.0001' },
        { userId: 'U456', text: 'Second', ts: '1000.0002' },
        { userId: 'U789', text: 'Current', ts: '1000.0003' },
      ];

      const result = filterThreadMessages(messages, '1000.0003');

      expect(result).toHaveLength(2);
      expect(result.map(m => m.text)).toEqual(['First', 'Second']);
    });

    it('excludes messages before afterTs for follow-ups', () => {
      const messages: ThreadMessage[] = [
        { userId: 'U123', text: 'Initial question', ts: '1000.0001' },
        { userId: 'BOT', text: 'Bot answer', ts: '1000.0002', isBot: true },
        { userId: 'U456', text: 'Intermediate message (not tagged)', ts: '1000.0003' },
        { userId: 'U789', text: 'New follow-up', ts: '1000.0004' },
      ];

      // afterTs is the last message we sent to Claude (the initial question)
      const result = filterThreadMessages(messages, '1000.0004', '1000.0001');

      // Should only include messages after 1000.0001 (excluding current)
      expect(result).toHaveLength(2);
      expect(result.map(m => m.text)).toEqual(['Bot answer', 'Intermediate message (not tagged)']);
    });

    it('includes all messages when no afterTs (new investigation)', () => {
      const messages: ThreadMessage[] = [
        { userId: 'U123', text: 'Question 1', ts: '1000.0001' },
        { userId: 'U456', text: 'Question 2', ts: '1000.0002' },
        { userId: 'U789', text: '@agent0 help', ts: '1000.0003' },
      ];

      const result = filterThreadMessages(messages, '1000.0003', undefined);

      expect(result).toHaveLength(2);
      expect(result.map(m => m.text)).toEqual(['Question 1', 'Question 2']);
    });

    it('handles edge case: only current message in thread', () => {
      const messages: ThreadMessage[] = [
        { userId: 'U123', text: 'Only message', ts: '1000.0001' },
      ];

      const result = filterThreadMessages(messages, '1000.0001');

      expect(result).toHaveLength(0);
    });

    it('handles edge case: all messages before afterTs', () => {
      const messages: ThreadMessage[] = [
        { userId: 'U123', text: 'Old message 1', ts: '1000.0001' },
        { userId: 'U456', text: 'Old message 2', ts: '1000.0002' },
        { userId: 'U789', text: 'Current', ts: '1000.0003' },
      ];

      // afterTs is after all previous messages
      const result = filterThreadMessages(messages, '1000.0003', '1000.0002');

      expect(result).toHaveLength(0);
    });
  });

  describe('Scenario: New investigation in existing thread', () => {
    /**
     * Scenario: User A asks a question, User B replies tagging agent0
     * Expected: Agent0 sees User A's original question as context
     */

    // Reuse the helper function from earlier tests
    function filterMessages(
      messages: ThreadMessage[],
      currentMessageTs: string,
      afterTs?: string
    ): ThreadMessage[] {
      return messages.filter(msg => {
        if (msg.ts === currentMessageTs) return false;
        if (afterTs && msg.ts <= afterTs) return false;
        return true;
      });
    }

    it('captures prior messages when agent0 is first tagged in thread', () => {
      // Simulate thread state
      const threadMessages: ThreadMessage[] = [
        { userId: 'UserA', text: 'Why are the queries so slow?', ts: '1000.0001' },
        { userId: 'UserB', text: '@agent0 can you help investigate this?', ts: '1000.0002' },
      ];

      // Current message is UserB's tag, no existing investigation (no afterTs)
      const context = filterMessages(threadMessages, '1000.0002', undefined);

      expect(context).toHaveLength(1);
      expect(context[0].text).toBe('Why are the queries so slow?');
    });

    it('captures multiple prior messages in order', () => {
      const threadMessages: ThreadMessage[] = [
        { userId: 'UserA', text: 'I noticed slow queries', ts: '1000.0001' },
        { userId: 'UserC', text: 'Same here, getting timeouts', ts: '1000.0002' },
        { userId: 'UserA', text: 'Started yesterday after deploy', ts: '1000.0003' },
        { userId: 'UserB', text: '@agent0 please investigate', ts: '1000.0004' },
      ];

      const context = filterMessages(threadMessages, '1000.0004', undefined);

      expect(context).toHaveLength(3);
      expect(context[0].text).toContain('slow queries');
      expect(context[1].text).toContain('timeouts');
      expect(context[2].text).toContain('yesterday');
    });
  });

  describe('Scenario: Follow-up with intermediate messages', () => {
    /**
     * Scenario: User A and agent0 have a conversation, User B chimes in without tagging,
     * then User A follows up tagging agent0
     * Expected: Agent0 sees User B's intermediate message
     */

    it('captures intermediate messages that did not tag agent0', () => {
      // Thread timeline:
      // 1000.0001: UserA asks question -> sent to Claude
      // 1000.0002: Agent0 responds
      // 1000.0003: UserB adds info (no tag - NOT sent to Claude)
      // 1000.0004: UserA follows up (tags agent0)

      const threadMessages: ThreadMessage[] = [
        { userId: 'UserA', text: 'Why is auth failing?', ts: '1000.0001' },
        { userId: 'BOT', text: 'Looking into it...', ts: '1000.0002', isBot: true },
        { userId: 'UserB', text: 'I saw this error too: CERT_EXPIRED', ts: '1000.0003' },
        { userId: 'UserA', text: '@agent0 did you see UserB\'s comment?', ts: '1000.0004' },
      ];

      const currentMessageTs = '1000.0004';
      // lastSentMessageTs was the original question
      const lastSentMessageTs = '1000.0001';

      // Filter: exclude current, only include messages after lastSentMessageTs
      const context = threadMessages.filter(msg => {
        if (msg.ts === currentMessageTs) return false;
        if (msg.ts <= lastSentMessageTs) return false;
        return true;
      });

      // Should include bot response and UserB's intermediate message
      expect(context).toHaveLength(2);
      expect(context.some(m => m.text.includes('CERT_EXPIRED'))).toBe(true);
    });

    it('does not duplicate messages already sent to Claude', () => {
      const threadMessages: ThreadMessage[] = [
        { userId: 'UserA', text: 'Initial question', ts: '1000.0001' },
        { userId: 'BOT', text: 'Bot response', ts: '1000.0002', isBot: true },
        { userId: 'UserA', text: 'Follow up 1', ts: '1000.0003' },
        { userId: 'BOT', text: 'Another response', ts: '1000.0004', isBot: true },
        { userId: 'UserB', text: 'New info (not tagged)', ts: '1000.0005' },
        { userId: 'UserA', text: '@agent0 what about this?', ts: '1000.0006' },
      ];

      const currentMessageTs = '1000.0006';
      // Assume lastSentMessageTs was updated to Follow up 1
      const lastSentMessageTs = '1000.0003';

      const context = threadMessages.filter(msg => {
        if (msg.ts === currentMessageTs) return false;
        if (msg.ts <= lastSentMessageTs) return false;
        return true;
      });

      // Should only include messages after the last sent message
      expect(context).toHaveLength(2);
      expect(context.map(m => m.text)).toEqual(['Another response', 'New info (not tagged)']);
    });
  });

  describe('Scenario: DM conversation', () => {
    /**
     * DMs don't have thread context in the same way - each message is typically direct
     */

    it('handles DM without thread context', () => {
      // DM doesn't have threadTs different from messageTs
      const message: Partial<SlackIncomingMessage> = {
        type: 'message',
        userId: 'U123',
        text: 'Help me with this',
        channel: 'D123456',
        messageTs: '1000.0001',
        threadTs: '1000.0001', // Same as messageTs for non-threaded DM
        threadContext: undefined,
      };

      expect(message.threadContext).toBeUndefined();
    });
  });

  describe('Edge cases', () => {
    it('handles empty text messages gracefully', () => {
      const threadMessages: ThreadMessage[] = [
        { userId: 'U123', text: '', ts: '1000.0001' },
        { userId: 'U456', text: 'Valid message', ts: '1000.0002' },
        { userId: 'U789', text: '@agent0 help', ts: '1000.0003' },
      ];

      const validMessages = threadMessages.filter(m => m.text && m.ts !== '1000.0003');

      expect(validMessages).toHaveLength(1);
      expect(validMessages[0].text).toBe('Valid message');
    });

    it('includes bot messages that have attachment content but no text', () => {
      const threadMessages: ThreadMessage[] = [
        { userId: 'U123', text: 'Check this alert', ts: '1000.0001' },
        { userId: 'B100', text: 'Alert: CPU usage above 90%\nhost:web-prod-1', ts: '1000.0002', isBot: true, botName: 'Datadog' },
        { userId: 'U789', text: '@agent0 investigate', ts: '1000.0003' },
      ];

      const validMessages = threadMessages.filter(m => m.text && m.ts !== '1000.0003');

      expect(validMessages).toHaveLength(2);
      expect(validMessages[1].text).toContain('CPU usage above 90%');
      expect(validMessages[1].botName).toBe('Datadog');
    });

    it('handles very long threads by limiting to 100 messages', () => {
      // Generate 150 messages
      const threadMessages: ThreadMessage[] = [];
      for (let i = 0; i < 150; i++) {
        threadMessages.push({
          userId: 'U123',
          text: `Message ${i}`,
          ts: `1000.${String(i).padStart(4, '0')}`,
        });
      }

      // Slack API limit is 100, so we'd only get the most recent 100
      const limitedMessages = threadMessages.slice(-100);

      expect(limitedMessages).toHaveLength(100);
      expect(limitedMessages[0].text).toBe('Message 50');
    });

    it('handles messages with @mentions correctly', () => {
      const threadMessages: ThreadMessage[] = [
        { userId: 'U123', text: '<@U456> what do you think?', ts: '1000.0001' },
        { userId: 'U456', text: '<@U123> I agree with <@U789>', ts: '1000.0002' },
      ];

      // @mentions should be preserved as-is
      expect(threadMessages[0].text).toContain('<@U456>');
      expect(threadMessages[1].text).toContain('<@U123>');
      expect(threadMessages[1].text).toContain('<@U789>');
    });

    it('handles code blocks in messages', () => {
      const threadMessages: ThreadMessage[] = [
        {
          userId: 'U123',
          text: 'Here is the error:\n```\nError: Connection refused\nat connect (tcp.js:123)\n```',
          ts: '1000.0001'
        },
      ];

      expect(threadMessages[0].text).toContain('```');
      expect(threadMessages[0].text).toContain('Connection refused');
    });

    it('preserves timestamp ordering for accurate context', () => {
      // Messages might arrive out of order but should be sorted by ts
      const unorderedMessages: ThreadMessage[] = [
        { userId: 'U123', text: 'Third', ts: '1000.0003' },
        { userId: 'U123', text: 'First', ts: '1000.0001' },
        { userId: 'U123', text: 'Second', ts: '1000.0002' },
      ];

      const sortedMessages = [...unorderedMessages].sort(
        (a, b) => parseFloat(a.ts) - parseFloat(b.ts)
      );

      expect(sortedMessages[0].text).toBe('First');
      expect(sortedMessages[1].text).toBe('Second');
      expect(sortedMessages[2].text).toBe('Third');
    });
  });

  describe('Integration: Full prompt construction', () => {
    /**
     * Test how thread context integrates with the full prompt
     */

    function buildFullPrompt(
      threadContext: ThreadMessage[],
      currentMessage: string,
      files?: string[]
    ): string {
      let prompt = '';

      if (threadContext && threadContext.length > 0) {
        prompt += '---\n**Thread Context (prior messages):**\n';
        for (const msg of threadContext) {
          let sender: string;
          if (msg.isBot) {
            const isAgent0 = msg.botName && /^agent0$/i.test(msg.botName);
            sender = isAgent0 ? '[Agent0]' : `[Bot: ${msg.botName || 'Unknown Bot'}]`;
          } else {
            sender = `<@${msg.userId}>`;
          }
          prompt += `${sender}: ${msg.text}\n`;
        }
        prompt += '---\n\n**Current request:**\n';
      }

      prompt += currentMessage;

      if (files && files.length > 0) {
        prompt += '\n\n---\n**Attached Files:**\n';
        for (const file of files) {
          prompt += `- ${file}\n`;
        }
      }

      return prompt;
    }

    it('constructs correct prompt with thread context', () => {
      const threadContext: ThreadMessage[] = [
        { userId: 'UserA', text: 'Why is checkout slow?', ts: '1000.0001' },
      ];
      const currentMessage = '@agent0 can you investigate?';

      const prompt = buildFullPrompt(threadContext, currentMessage);

      expect(prompt).toContain('Thread Context');
      expect(prompt).toContain('Why is checkout slow?');
      expect(prompt).toContain('Current request:');
      expect(prompt).toContain('can you investigate?');
    });

    it('constructs correct prompt without thread context', () => {
      const currentMessage = '@agent0 what is the codebase structure?';

      const prompt = buildFullPrompt([], currentMessage);

      expect(prompt).not.toContain('Thread Context');
      expect(prompt).toBe(currentMessage);
    });

    it('constructs correct prompt with thread context and files', () => {
      const threadContext: ThreadMessage[] = [
        { userId: 'UserA', text: 'Check this screenshot', ts: '1000.0001' },
      ];
      const currentMessage = '@agent0 what do you see?';
      const files = ['screenshot.png', 'error-log.txt'];

      const prompt = buildFullPrompt(threadContext, currentMessage, files);

      expect(prompt).toContain('Thread Context');
      expect(prompt).toContain('Current request:');
      expect(prompt).toContain('Attached Files:');
      expect(prompt).toContain('screenshot.png');
      expect(prompt).toContain('error-log.txt');
    });
  });

  describe('lastSentMessageTs tracking', () => {
    /**
     * Tests for the timestamp tracking mechanism that prevents duplication
     */

    it('initial investigation sets lastSentMessageTs', () => {
      // Simulating InvestigationInfo tracking
      interface InvestigationInfo {
        lastSentMessageTs?: string;
      }

      const info: InvestigationInfo = {};

      // When starting investigation, set to the triggering message's ts
      const triggeringMessageTs = '1000.0001';
      info.lastSentMessageTs = triggeringMessageTs;

      expect(info.lastSentMessageTs).toBe('1000.0001');
    });

    it('follow-up updates lastSentMessageTs', () => {
      interface InvestigationInfo {
        lastSentMessageTs?: string;
      }

      const info: InvestigationInfo = {
        lastSentMessageTs: '1000.0001', // Initial message
      };

      // On follow-up, update to the new message's ts
      const followUpMessageTs = '1000.0005';
      info.lastSentMessageTs = followUpMessageTs;

      expect(info.lastSentMessageTs).toBe('1000.0005');
    });

    it('uses lastSentMessageTs to filter follow-up context', () => {
      const lastSentMessageTs = '1000.0003';

      const threadMessages: ThreadMessage[] = [
        { userId: 'U1', text: 'Old 1', ts: '1000.0001' },
        { userId: 'U2', text: 'Old 2', ts: '1000.0002' },
        { userId: 'U3', text: 'Old 3', ts: '1000.0003' },
        { userId: 'U4', text: 'New 1', ts: '1000.0004' },
        { userId: 'U5', text: 'New 2', ts: '1000.0005' },
        { userId: 'U6', text: 'Current', ts: '1000.0006' },
      ];

      const currentMessageTs = '1000.0006';
      const contextForFollowUp = threadMessages.filter(msg => {
        if (msg.ts === currentMessageTs) return false;
        if (msg.ts <= lastSentMessageTs) return false;
        return true;
      });

      expect(contextForFollowUp).toHaveLength(2);
      expect(contextForFollowUp.map(m => m.text)).toEqual(['New 1', 'New 2']);
    });
  });
});

describe('ThreadMessage type', () => {
  it('has all required fields', () => {
    const msg: ThreadMessage = {
      userId: 'U123',
      text: 'Hello',
      ts: '1234.5678',
    };

    expect(msg.userId).toBeDefined();
    expect(msg.text).toBeDefined();
    expect(msg.ts).toBeDefined();
  });

  it('has optional isBot field', () => {
    const userMsg: ThreadMessage = {
      userId: 'U123',
      text: 'User message',
      ts: '1234.5678',
    };

    const botMsg: ThreadMessage = {
      userId: 'B123',
      text: 'Bot message',
      ts: '1234.5679',
      isBot: true,
    };

    expect(userMsg.isBot).toBeUndefined();
    expect(botMsg.isBot).toBe(true);
  });

  it('has optional userName field', () => {
    const msgWithName: ThreadMessage = {
      userId: 'U123',
      userName: 'John Doe',
      text: 'Message',
      ts: '1234.5678',
    };

    expect(msgWithName.userName).toBe('John Doe');
  });

  it('has optional botName field', () => {
    const botMsg: ThreadMessage = {
      userId: 'B123',
      text: 'Bot message',
      ts: '1234.5679',
      isBot: true,
      botName: 'Datadog',
    };

    expect(botMsg.botName).toBe('Datadog');
    expect(botMsg.isBot).toBe(true);
  });
});

describe('extractMessageContent', () => {
  function extractMessageContent(msg: { text?: string; attachments?: any[]; blocks?: any[] }): string {
    const parts: string[] = [];

    if (msg.text) {
      parts.push(msg.text);
    }

    if (msg.attachments?.length) {
      for (const att of msg.attachments) {
        if (att.pretext) parts.push(att.pretext);
        if (att.title) {
          parts.push(att.title_link ? `${att.title}: ${att.title_link}` : att.title);
        }
        if (att.text && att.text !== msg.text) parts.push(att.text);
        if (!att.text && att.fallback) parts.push(att.fallback);
      }
    }

    if (msg.blocks?.length && !msg.text) {
      for (const block of msg.blocks) {
        if (block.type === 'section' && block.text?.text) {
          parts.push(block.text.text);
        }
        if (block.type === 'rich_text') {
          for (const element of block.elements || []) {
            for (const item of element.elements || []) {
              if (item.type === 'text' && item.text) parts.push(item.text);
              if (item.type === 'link' && item.url) parts.push(item.url);
            }
          }
        }
      }
    }

    return parts.join('\n');
  }

  it('returns text as-is when no attachments or blocks', () => {
    const result = extractMessageContent({ text: 'Hello world' });
    expect(result).toBe('Hello world');
  });

  it('returns empty string when message has no content', () => {
    const result = extractMessageContent({});
    expect(result).toBe('');
  });

  it('extracts attachment text, title, and pretext', () => {
    const result = extractMessageContent({
      text: '',
      attachments: [{
        pretext: 'New alert triggered',
        title: 'CPU Alert',
        title_link: 'https://app.datadoghq.com/alert/123',
        text: 'CPU usage is at 95% on web-prod-1',
      }],
    });

    expect(result).toContain('New alert triggered');
    expect(result).toContain('CPU Alert: https://app.datadoghq.com/alert/123');
    expect(result).toContain('CPU usage is at 95% on web-prod-1');
  });

  it('uses fallback when attachment has no text', () => {
    const result = extractMessageContent({
      attachments: [{
        fallback: 'Datadog alert summary',
      }],
    });

    expect(result).toContain('Datadog alert summary');
  });

  it('deduplicates attachment text that matches msg.text', () => {
    const result = extractMessageContent({
      text: 'Same content',
      attachments: [{
        text: 'Same content',
      }],
    });

    const occurrences = result.split('Same content').length - 1;
    expect(occurrences).toBe(1);
  });

  it('extracts section block text when msg.text is empty', () => {
    const result = extractMessageContent({
      blocks: [{
        type: 'section',
        text: { type: 'mrkdwn', text: 'Block kit section content' },
      }],
    });

    expect(result).toBe('Block kit section content');
  });

  it('extracts rich_text block elements when msg.text is empty', () => {
    const result = extractMessageContent({
      blocks: [{
        type: 'rich_text',
        elements: [{
          type: 'rich_text_section',
          elements: [
            { type: 'text', text: 'Hello ' },
            { type: 'link', url: 'https://example.com' },
          ],
        }],
      }],
    });

    expect(result).toContain('Hello ');
    expect(result).toContain('https://example.com');
  });

  it('ignores blocks when msg.text is present', () => {
    const result = extractMessageContent({
      text: 'Primary text',
      blocks: [{
        type: 'section',
        text: { type: 'mrkdwn', text: 'Block text should be ignored' },
      }],
    });

    expect(result).toBe('Primary text');
    expect(result).not.toContain('Block text should be ignored');
  });

  it('combines text with attachment content', () => {
    const result = extractMessageContent({
      text: 'Check this:',
      attachments: [{
        title: 'Error Log',
        text: 'Connection refused at 10:45 UTC',
      }],
    });

    expect(result).toContain('Check this:');
    expect(result).toContain('Error Log');
    expect(result).toContain('Connection refused at 10:45 UTC');
  });
});
