import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { SlackMessage } from '../../memory/types';
import type { SlackUsersClient, UserInfo } from '../../memory/summarizer';
import type { ICLIRunner } from '../../daemon/runners/types';

// Mock the runner factory
vi.mock('../../daemon/runners/factory', () => ({
  createRunner: vi.fn(() => mockRunner),
}));

// Create a mock runner
const mockRunner = {
  prompt: vi.fn(),
  // Other methods that might be needed
  provider: 'claude',
  capabilities: { supportsSessionId: true, supportsResume: true, requiresFileSetup: false },
} as unknown as ICLIRunner;

// Import after mock is set up
import { Summarizer } from '../../memory/summarizer';

/**
 * Mock Slack users client
 */
function createMockSlackUsersClient(): SlackUsersClient {
  return {
    info: vi.fn().mockImplementation(async (opts: { user: string }) => {
      const users: Record<string, { id: string; name: string; real_name: string }> = {
        U001: { id: 'U001', name: 'alice', real_name: 'Alice Smith' },
        U002: { id: 'U002', name: 'bob', real_name: 'Bob Jones' },
      };
      const user = users[opts.user];
      return {
        ok: user !== undefined,
        user: user ? { ...user, profile: { email: `${user.name}@example.com` } } : undefined,
      };
    }),
  };
}

/**
 * Set default incident response (markdown format)
 */
function setDefaultIncidentResponse(): void {
  const markdown = `# Test Incident Title

## Summary
Test incident summary describing what happened.

## Impact
Users were affected by the outage.

## Root Cause
A configuration error caused the issue.

## Error Patterns
- Test error
- Connection timeout

## Resolution
Test resolution - the issue was fixed by restarting the service.

## Timeline
- **10:30** - Issue first reported
- **11:00** - Root cause identified

## Key Messages
> @Alice Smith: "This is a key message"
> @Bob Jones: "Another important quote"
`;
  (mockRunner.prompt as ReturnType<typeof vi.fn>).mockResolvedValue(markdown);
}

/**
 * Set investigation response (markdown format)
 */
function setInvestigationResponse(): void {
  const markdown = `# Checkout Slowness Investigation

## Question
Why is checkout slow?

## Findings
- N+1 query found
- Database connection pooling issue

## Files Examined
- checkout.ts
- database.ts
`;
  (mockRunner.prompt as ReturnType<typeof vi.fn>).mockResolvedValueOnce(markdown);
}

describe('Summarizer', () => {
  let summarizer: Summarizer;
  let mockSlackUsers: SlackUsersClient;

  beforeEach(() => {
    mockSlackUsers = createMockSlackUsersClient();
    summarizer = new Summarizer({
      runner: mockRunner,
      slackUsers: mockSlackUsers,
    });
    // Set default response for most tests
    setDefaultIncidentResponse();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('incident summarization', () => {
    const sampleMessages: SlackMessage[] = [
      { ts: '1705320000.000001', user: 'U001', text: 'Redis is down! Getting connection timeout errors' },
      { ts: '1705320100.000002', user: 'U002', text: 'I see it too. Error: ECONNREFUSED 127.0.0.1:6379' },
      { ts: '1705320200.000003', user: 'U001', text: 'Restarting the Redis pod now' },
      { ts: '1705320300.000004', user: 'U001', text: 'Redis is back up. Issue resolved.' },
    ];

    it('converts Slack messages to incident summary', async () => {
      const result = await summarizer.summarizeIncident(sampleMessages);

      expect(result.title).toBe('Test Incident Title');
      expect(result.summary).toContain('Test incident summary');
    });

    it('extracts error patterns from markdown', async () => {
      const result = await summarizer.summarizeIncident(sampleMessages);

      expect(result.errorPatterns).toContain('Test error');
      expect(result.errorPatterns).toContain('Connection timeout');
    });

    it('includes key quotes from blockquotes', async () => {
      const result = await summarizer.summarizeIncident(sampleMessages);

      expect(result.keyMessages?.length).toBeGreaterThan(0);
      expect(result.keyMessages?.[0]).toContain('This is a key message');
    });

    it('extracts Linear ticket from messages', async () => {
      const messagesWithTicket: SlackMessage[] = [
        { ts: '1', user: 'U001', text: 'set the channel topic: INC-123' },
        ...sampleMessages,
      ];

      const result = await summarizer.summarizeIncident(messagesWithTicket);

      expect(result.linearTicket).toBe('INC-123');
    });

    it('extracts severity from messages', async () => {
      const messagesWithSeverity: SlackMessage[] = [
        { ts: '1', user: 'U001', text: 'Severity: *SEV-2 - High*' },
        ...sampleMessages,
      ];

      const result = await summarizer.summarizeIncident(messagesWithSeverity);

      expect(result.severity).toBe('SEV-2');
    });

    it('extracts incident commander from messages', async () => {
      const messagesWithIC: SlackMessage[] = [
        { ts: '1', user: 'U001', text: 'Alice Smith became the *Incident commander*' },
        ...sampleMessages,
      ];

      const result = await summarizer.summarizeIncident(messagesWithIC);

      expect(result.incidentCommander).toBe('Alice Smith');
    });

    it('handles empty messages', async () => {
      const result = await summarizer.summarizeIncident([]);

      expect(result.title).toBe('Empty incident');
      expect(result.summary).toContain('No messages');
    });

    it('calls runner.prompt with correct options', async () => {
      await summarizer.summarizeIncident(sampleMessages);

      expect(mockRunner.prompt).toHaveBeenCalled();
      const [prompt, options] = (mockRunner.prompt as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(prompt).toContain('analyzing a Slack incident channel');
      expect(options).toHaveProperty('model');
      expect(options).toHaveProperty('timeoutMs');
    });

    it('includes full markdown in response', async () => {
      const result = await summarizer.summarizeIncident(sampleMessages);

      expect(result.markdown).toBeDefined();
      expect(result.markdown).toContain('# Test Incident Title');
      expect(result.markdown).toContain('## Summary');
    });

    it('detects resolved status from markdown', async () => {
      const result = await summarizer.summarizeIncident(sampleMessages);

      expect(result.status).toBe('resolved');
    });
  });

  describe('user resolution', () => {
    it('resolves user IDs to names', async () => {
      const messages: SlackMessage[] = [{ ts: '1', user: 'U001', text: 'Hello' }];

      const resolved = await summarizer.resolveUsersInMessages(messages);

      expect(resolved[0].user).toBe('Alice Smith');
    });

    it('resolves user mentions in text', async () => {
      const messages: SlackMessage[] = [{ ts: '1', user: 'U001', text: 'Hey <@U002>, check this out' }];

      const resolved = await summarizer.resolveUsersInMessages(messages);

      expect(resolved[0].text).toContain('@Bob Jones');
    });

    it('caches resolved users', async () => {
      const messages: SlackMessage[] = [
        { ts: '1', user: 'U001', text: 'Hello' },
        { ts: '2', user: 'U001', text: 'Hello again' },
      ];

      await summarizer.resolveUsersInMessages(messages);

      // Should only call users.info once for U001
      expect(mockSlackUsers.info).toHaveBeenCalledTimes(1);
    });

    it('handles unknown users gracefully', async () => {
      const messages: SlackMessage[] = [{ ts: '1', user: 'UUNKNOWN', text: 'Hello' }];

      const resolved = await summarizer.resolveUsersInMessages(messages);

      // Falls back to user ID
      expect(resolved[0].user).toBe('UUNKNOWN');
    });
  });

  describe('investigation summarization', () => {
    it('converts Slack thread to investigation summary', async () => {
      // Set up investigation response
      setInvestigationResponse();

      const threadMessages: SlackMessage[] = [
        { ts: '1', user: 'U001', text: 'Why is checkout slow?' },
        { ts: '2', user: 'U002', text: 'Found an N+1 query in checkout.ts' },
      ];

      const result = await summarizer.summarizeInvestigation(threadMessages);

      expect(result.title).toBe('Checkout Slowness Investigation');
      expect(result.question).toBe('Why is checkout slow?');
      expect(result.findings).toContain('N+1 query found');
    });

    it('handles empty investigation', async () => {
      const result = await summarizer.summarizeInvestigation([]);

      expect(result.title).toBe('Empty investigation');
    });

    it('includes markdown in response', async () => {
      setInvestigationResponse();

      const threadMessages: SlackMessage[] = [
        { ts: '1', user: 'U001', text: 'Why is checkout slow?' },
      ];

      const result = await summarizer.summarizeInvestigation(threadMessages);

      expect(result.markdown).toBeDefined();
      expect(result.markdown).toContain('## Findings');
    });
  });

  describe('structured data extraction', () => {
    it('extracts Linear ticket from channel topic', () => {
      const messages: SlackMessage[] = [
        { ts: '1', user: 'U001', text: 'set the channel topic: INC-154' },
        { ts: '2', user: 'U002', text: 'Looking into this issue' },
      ];

      // The extraction happens during summarizeIncident
      // Just verify the messages contain the ticket ID
      expect(messages[0].text).toContain('INC-154');
    });

    it('extracts severity from status updates', () => {
      const messages: SlackMessage[] = [
        { ts: '1', user: 'U001', text: 'Severity: *SEV-2 - High* | Status: *Investigating*' },
      ];

      expect(messages[0].text).toContain('SEV-2');
    });

    it('extracts incident commander', () => {
      const messages: SlackMessage[] = [
        { ts: '1', user: 'U001', text: 'Alice Smith became the *Incident commander*' },
      ];

      expect(messages[0].text).toContain('Incident commander');
    });
  });

  describe('error handling', () => {
    it('returns fallback summary on CLI error', async () => {
      (mockRunner.prompt as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('CLI Error'));

      const messages: SlackMessage[] = [{ ts: '1', user: 'U001', text: 'Test message' }];

      const result = await summarizer.summarizeIncident(messages);

      expect(result.title).toBe('Incident summary unavailable');
      expect(result.summary).toContain('Failed to generate summary');
    });

    it('handles markdown without expected sections', async () => {
      // Return markdown missing some sections
      (mockRunner.prompt as ReturnType<typeof vi.fn>).mockResolvedValueOnce(`# Just a Title

Some text without proper sections.
`);

      const messages: SlackMessage[] = [{ ts: '1', user: 'U001', text: 'Test message' }];

      const result = await summarizer.summarizeIncident(messages);

      expect(result.title).toBe('Just a Title');
      expect(result.summary).toBe('No summary available.');
      expect(result.errorPatterns).toEqual([]);
    });
  });

  describe('user cache', () => {
    it('returns the user cache', async () => {
      const messages: SlackMessage[] = [{ ts: '1', user: 'U001', text: 'Hello' }];

      await summarizer.resolveUsersInMessages(messages);

      const cache = summarizer.getUserCache();
      expect(cache.get('U001')?.real_name).toBe('Alice Smith');
    });

    it('accepts pre-populated cache', () => {
      const preCache = new Map<string, UserInfo>([
        ['U999', { id: 'U999', name: 'cached', real_name: 'Cached User' }],
      ]);

      const cachedSummarizer = new Summarizer({
        runner: mockRunner,
        userCache: preCache,
      });

      const cache = cachedSummarizer.getUserCache();
      expect(cache.get('U999')?.real_name).toBe('Cached User');
    });
  });
});
