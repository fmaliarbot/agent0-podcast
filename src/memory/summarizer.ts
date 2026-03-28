/**
 * Memory Summarizer
 *
 * Uses Claude CLI to summarize Slack messages into markdown documents.
 * Includes user ID resolution and structured data extraction.
 *
 * Uses the generic CLI runner infrastructure for:
 * - Consistent behavior with investigations
 * - Support for different CLI providers (Claude, Codex, etc.)
 * - Proper OAuth/API key handling via buildClaudeEnv
 */

import { createRunner } from '../daemon/runners/factory';
import type { ICLIRunner } from '../daemon/runners/types';
import type { SlackMessage, IncidentSummary, InvestigationSummary, IncidentPerson, ThreadPerson, ThreadCategory, LinearTicketStatus } from './types';
import type { LinearClient, LinearTicket } from '../linear/client';

// =============================================================================
// Configuration
// =============================================================================

/**
 * Get summarizer provider from env (defaults to CLI_PROVIDER or 'claude')
 */
function getSummarizerProvider(): 'claude' | 'codex' {
  const provider = process.env.SUMMARIZER_PROVIDER || process.env.CLI_PROVIDER || 'claude';
  return provider as 'claude' | 'codex';
}

/**
 * Get summarizer model from env (defaults to 'haiku' for cost efficiency)
 */
function getSummarizerModel(): string {
  return process.env.SUMMARIZER_MODEL || 'haiku';
}

// =============================================================================
// Types
// =============================================================================

export interface UserInfo {
  id: string;
  name: string;
  real_name?: string;
  email?: string;
}

export interface SlackUsersClient {
  info: (options: { user: string }) => Promise<{
    ok: boolean;
    user?: {
      id: string;
      name: string;
      real_name?: string;
      profile?: { email?: string };
    };
  }>;
}

export interface SummarizerOptions {
  /** CLI runner to use (defaults to createRunner(SUMMARIZER_PROVIDER)) */
  runner?: ICLIRunner;
  /** Model to use (defaults to SUMMARIZER_MODEL env var or 'haiku') */
  model?: string;
  /** Slack users client for resolving user IDs */
  slackUsers?: SlackUsersClient;
  /** Pre-populated user cache (for testing) */
  userCache?: Map<string, UserInfo>;
  /** Timeout in milliseconds (defaults to 120000) */
  timeoutMs?: number;
  /** Linear client for enriching ticket status (optional) */
  linearClient?: LinearClient;
}

// Extended incident summary with more structured data
export interface ExtendedIncidentSummary extends IncidentSummary {
  linearTicket?: string;
  /** Enriched Linear ticket status from API */
  linearStatus?: LinearTicketStatus;
  severity?: string;
  incidentCommander?: string;
  status?: 'investigating' | 'identified' | 'monitoring' | 'resolved';
  rootCause?: string;
  impact?: string;
  timeline?: Array<{ time: string; event: string }>;
  /** People involved with roles and knowledge levels */
  peopleInvolved?: IncidentPerson[];
  /** The full markdown content (for direct file writing) */
  markdown?: string;
}

const DEFAULT_TIMEOUT_MS = 120000;

// =============================================================================
// Prompts - Ask for Markdown directly
// =============================================================================

const INCIDENT_PROMPT = `You are analyzing a Slack incident channel to create a comprehensive summary for future reference and searchability.

Given the following Slack messages from an incident channel, write a markdown document with these sections:

# [Descriptive Title - max 100 chars]

## Summary
A detailed 3-5 sentence summary explaining what happened, the impact, who was involved, and how it was discovered.

## Impact
What systems/users were affected and how.

## Root Cause
What caused the issue (if identified). Write "Under investigation" if not yet determined.

## Error Patterns
List specific error messages, codes, or patterns mentioned as bullet points.

## Resolution
How it was fixed (if resolved). Write "Ongoing" if not yet resolved.

## People Involved
List each person involved with their role and knowledge level. Use this format for each person:
- **@PersonName** - [Role] (Knowledge: High/Medium/Low) - Brief contribution description

Roles to identify:
- **Reporter**: First person to notice/report the issue
- **Investigator**: People who analyzed the problem, looked at logs, debugged
- **Fixer**: People who wrote code, deployed fixes, or implemented solutions
- **Incident Commander**: Person coordinating the response (if identified)
- **Stakeholder**: Product/business people tracking impact
- **Observer**: People who asked questions or were kept informed but didn't actively contribute

Knowledge levels:
- **High**: Deep understanding of root cause and fix, could explain to others
- **Medium**: Involved in discussion, understands the issue generally
- **Low**: Mentioned or asked questions but limited involvement

## Timeline
Key events with timestamps as bullet points (e.g., "- **10:30** - Issue first reported")

## Key Messages
3-5 important quotes that capture critical information, formatted as:
> @PersonName: "quote text"

IMPORTANT: Write ONLY the markdown content. Do not include any JSON, code blocks, or explanatory text.

Messages (usernames are shown as @RealName):
`;

const THREAD_SUMMARY_PROMPT = `You are analyzing a Slack thread conversation to decide if it's worth preserving as organizational memory.

STEP 1 - VALUE ASSESSMENT:
First, evaluate if this thread has informational value worth preserving. Consider:
- Does it contain technical knowledge, debugging steps, or problem-solving?
- Does it document a business decision, product direction, or strategy?
- Does it contain design discussions, UX decisions, or user research insights?
- Would it help someone understand why something was built a certain way?
- Does it capture important context about priorities, trade-offs, or requirements?
- Does it contain information about people's expertise or responsibilities?

VALUABLE content includes:
- Technical discussions, debugging, architecture decisions
- Product discussions, feature planning, roadmap decisions
- Design/UX discussions, user feedback analysis
- Business decisions, strategy discussions, prioritization
- Process improvements, retrospective insights
- Knowledge sharing, explanations of how things work

NOT valuable (should skip):
- Casual chat, small talk, social messages
- Simple acknowledgments ("thanks!", "ok", "got it", "sounds good")
- Very short exchanges (< 3 substantive messages) with no real content
- Pure scheduling/coordination without decisions ("let's meet at 3pm")
- Automated bot messages with no human discussion

If the thread is NOT valuable, respond with ONLY this line:
SKIP: [brief reason, e.g. "casual chat", "simple acknowledgment", "no substantive content"]

STEP 2 - IF VALUABLE, CLASSIFY AND SUMMARIZE:

Category: [exactly one of: question, debugging, discussion, decision, announcement, feedback, status_update, feature_request, product, design, process]

Categories explained:
- question: Someone asking for help or information
- debugging: Troubleshooting, investigating issues, fixing problems
- discussion: General debate or exploration of options/approaches
- decision: A choice was made about how to proceed (technical or business)
- announcement: Information being shared (deployments, launches, news)
- feedback: Comments about a feature, process, or product
- status_update: Progress updates on ongoing work
- feature_request: Request for new functionality
- product: Product planning, requirements, roadmap, prioritization discussions
- design: UX/UI discussions, design decisions, user research
- process: Team process, workflow improvements, retrospectives

Then write a markdown document:

# [Descriptive Title - max 100 chars]

## Summary
A 2-3 sentence summary of the discussion.

## Topic
The main question or topic being discussed.

## Key Points
Important points, decisions, or conclusions as bullet points.

## Action Items
Any follow-up actions mentioned as bullet points (or "None identified" if none).

## Key Messages
2-3 important quotes formatted as:
> @PersonName: "quote text"

IMPORTANT:
- If not valuable, respond ONLY with "SKIP: reason"
- If valuable, start with "Category: xxx" then the markdown
- Do not include any JSON, code blocks, or explanatory text

Messages (usernames are shown as @RealName):
`;

const INVESTIGATION_PROMPT = `You are analyzing a Slack thread where someone asked @agent0 (an AI assistant) for help with code investigation.

Given the following Slack messages, write a markdown document with these sections:

# [Descriptive Title - max 80 chars]

## Question
The original question that was asked.

## Findings
Key findings or answers that were discovered as bullet points.

## Files Examined
Any files or code paths that were examined as bullet points (or "None mentioned" if none).

IMPORTANT: Write ONLY the markdown content. Do not include any JSON, code blocks, or explanatory text.

Messages:
`;

// =============================================================================
// Helper Functions
// =============================================================================

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Extract title from markdown (first # heading)
 */
function extractTitle(markdown: string): string {
  const match = markdown.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : 'Untitled';
}

/**
 * Extract a section from markdown
 * Note: Don't use 'm' flag - we need '$' to match end of string, not end of line
 */
function extractSection(markdown: string, sectionName: string): string | undefined {
  // Match "## SectionName" at start or after newline, capture until next "## " or end of string
  const regex = new RegExp(`(?:^|\\n)##\\s+${sectionName}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|$)`, 'i');
  const match = markdown.match(regex);
  return match ? match[1].trim() : undefined;
}

/**
 * Extract bullet points from a section
 */
function extractBulletPoints(section: string | undefined): string[] {
  if (!section) return [];
  const lines = section.split('\n');
  return lines
    .filter(line => line.trim().startsWith('-') || line.trim().startsWith('*'))
    .map(line => line.replace(/^[\s\-*]+/, '').trim())
    .filter(line => line.length > 0);
}

/**
 * Extract blockquotes from a section
 */
function extractBlockquotes(section: string | undefined): string[] {
  if (!section) return [];
  const lines = section.split('\n');
  return lines
    .filter(line => line.trim().startsWith('>'))
    .map(line => line.replace(/^>\s*/, '').trim())
    .filter(line => line.length > 0);
}

/**
 * Parse people involved section into structured data
 * Expected format: - **@PersonName** - [Role] (Knowledge: High/Medium/Low) - Brief description
 */
function extractPeopleInvolved(
  section: string | undefined,
  userCache?: Map<string, UserInfo>
): IncidentPerson[] {
  if (!section) return [];

  const people: IncidentPerson[] = [];
  const lines = section.split('\n').filter(line => line.trim().startsWith('-'));

  // Build reverse lookup: name -> user_id
  const nameToUserId = new Map<string, string>();
  if (userCache) {
    for (const [userId, info] of userCache) {
      // Match by real_name (primary) or name (fallback)
      if (info.real_name) {
        nameToUserId.set(info.real_name.toLowerCase(), userId);
      }
      if (info.name) {
        nameToUserId.set(info.name.toLowerCase(), userId);
      }
    }
  }

  for (const line of lines) {
    // Match pattern: - **@Name** - Role (Knowledge: Level) - Description
    // Or simpler: - **@Name** - Role (Knowledge: Level)
    const match = line.match(
      /\*\*@?([^*]+)\*\*\s*[-–]\s*\[?(\w+(?:\s+\w+)?)\]?\s*\(Knowledge:\s*(High|Medium|Low)\)/i
    );

    if (match) {
      const [, name, roleRaw, knowledgeLevel] = match;
      const trimmedName = name.trim();

      // Normalize role
      const roleMap: Record<string, IncidentPerson['role']> = {
        'reporter': 'reporter',
        'investigator': 'investigator',
        'fixer': 'fixer',
        'incident commander': 'incident_commander',
        'incident_commander': 'incident_commander',
        'stakeholder': 'stakeholder',
        'observer': 'observer',
      };

      const role = roleMap[roleRaw.toLowerCase()] || 'observer';

      // Extract contribution (text after the knowledge level parenthesis)
      const contributionMatch = line.match(/\(Knowledge:\s*(?:High|Medium|Low)\)\s*[-–]?\s*(.+)$/i);
      const contribution = contributionMatch ? contributionMatch[1].trim() : undefined;

      // Look up user_id by name
      const userId = nameToUserId.get(trimmedName.toLowerCase());

      people.push({
        name: trimmedName,
        user_id: userId,
        role,
        knowledge_level: knowledgeLevel.toLowerCase() as 'high' | 'medium' | 'low',
        contribution,
      });
    }
  }

  return people;
}

/**
 * Extract Linear ticket from messages (INC-XXX, ENG-XXX, etc.)
 */
function extractLinearTicket(messages: SlackMessage[]): string | undefined {
  for (const msg of messages) {
    // Look in channel topic messages
    if (msg.text.includes('set the channel topic:')) {
      const match = msg.text.match(/\b([A-Z]+-\d+)\b/);
      if (match) return match[1];
    }
    // Look for ticket mentions in any message
    const match = msg.text.match(/\b(INC-\d+|ENG-\d+|BUG-\d+)\b/);
    if (match) return match[1];
  }
  return undefined;
}

/**
 * Extract severity from messages
 */
function extractSeverity(messages: SlackMessage[]): string | undefined {
  for (const msg of messages) {
    const match = msg.text.match(/\b(SEV-[1-5]|Severity:\s*\*?(SEV-[1-5]|High|Medium|Low|Critical))/i);
    if (match) {
      return match[1].toUpperCase().replace('SEVERITY:', '').replace(/\*/g, '').trim();
    }
  }
  return undefined;
}

/**
 * Extract incident commander from messages
 */
function extractIncidentCommander(
  messages: SlackMessage[],
  _userCache: Map<string, UserInfo>
): string | undefined {
  for (const msg of messages) {
    // Look for "became the Incident commander" pattern
    const icMatch = msg.text.match(/(.+?)\s+became the\s+\*?Incident commander\*?/i);
    if (icMatch) {
      return icMatch[1].trim();
    }
  }
  return undefined;
}

/**
 * Detect status from markdown content
 */
function detectStatus(markdown: string): 'investigating' | 'identified' | 'monitoring' | 'resolved' | undefined {
  const resolution = extractSection(markdown, 'Resolution');
  if (!resolution) return undefined;

  const lower = resolution.toLowerCase();
  if (lower.includes('resolved') || lower.includes('fixed') || lower.includes('deployed')) {
    return 'resolved';
  }
  if (lower.includes('monitoring')) {
    return 'monitoring';
  }
  if (lower.includes('identified') || lower.includes('found')) {
    return 'identified';
  }
  if (lower.includes('ongoing') || lower.includes('investigating')) {
    return 'investigating';
  }
  return undefined;
}

// =============================================================================
// Summarizer Class
// =============================================================================

export class Summarizer {
  private runner: ICLIRunner;
  private model: string;
  private timeoutMs: number;
  private slackUsers?: SlackUsersClient;
  private userCache: Map<string, UserInfo>;
  private linearClient?: LinearClient;

  constructor(options: SummarizerOptions = {}) {
    this.runner = options.runner || createRunner(getSummarizerProvider());
    this.model = options.model || getSummarizerModel();
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.slackUsers = options.slackUsers;
    this.userCache = options.userCache || new Map();
    this.linearClient = options.linearClient;
  }

  /**
   * Set the Linear client for enriching ticket status
   */
  setLinearClient(client: LinearClient): void {
    this.linearClient = client;
  }

  /**
   * Fetch Linear ticket status for enrichment
   */
  async enrichLinearTicket(ticketIdentifier: string): Promise<LinearTicketStatus | undefined> {
    if (!this.linearClient) {
      return undefined;
    }

    try {
      console.log(`  Fetching Linear ticket status for ${ticketIdentifier}...`);
      const ticket = await this.linearClient.findTicketByIdentifier(ticketIdentifier);

      if (!ticket) {
        console.log(`  Linear ticket ${ticketIdentifier} not found`);
        return undefined;
      }

      // Map Linear state type to our state_type
      const stateTypeMap: Record<string, LinearTicketStatus['state_type']> = {
        'backlog': 'backlog',
        'unstarted': 'unstarted',
        'started': 'started',
        'completed': 'completed',
        'canceled': 'canceled',
      };

      // Determine state type from state name if not directly available
      // Linear states have types like 'started', 'completed', etc.
      let stateType: LinearTicketStatus['state_type'] = 'unstarted';
      const stateLower = ticket.state.name.toLowerCase();

      if (stateLower.includes('done') || stateLower.includes('complete')) {
        stateType = 'completed';
      } else if (stateLower.includes('progress') || stateLower.includes('review')) {
        stateType = 'started';
      } else if (stateLower.includes('cancel') || stateLower.includes('won\'t')) {
        stateType = 'canceled';
      } else if (stateLower.includes('backlog')) {
        stateType = 'backlog';
      }

      return {
        identifier: ticket.identifier,
        state: ticket.state.name,
        state_type: stateType,
        url: ticket.url,
        last_checked: new Date().toISOString(),
      };
    } catch (err) {
      console.warn(`  Failed to fetch Linear ticket ${ticketIdentifier}:`, (err as Error).message);
      return undefined;
    }
  }

  /**
   * Set the Slack users client for resolving user IDs
   */
  setSlackUsersClient(client: SlackUsersClient): void {
    this.slackUsers = client;
  }


  /**
   * Resolve a Slack user ID to user info
   */
  async resolveUser(userId: string): Promise<UserInfo> {
    // Check cache first
    const cached = this.userCache.get(userId);
    if (cached) return cached;

    // If no Slack client, return ID as name
    if (!this.slackUsers) {
      return { id: userId, name: userId };
    }

    try {
      const result = await this.slackUsers.info({ user: userId });
      if (result.ok && result.user) {
        const info: UserInfo = {
          id: userId,
          name: result.user.name,
          real_name: result.user.real_name,
          email: result.user.profile?.email,
        };
        this.userCache.set(userId, info);
        return info;
      }
    } catch (err) {
      console.warn(`Failed to resolve user ${userId}:`, err);
    }

    // Fallback to ID
    return { id: userId, name: userId };
  }

  /**
   * Resolve all user IDs in messages and return enriched messages
   */
  async resolveUsersInMessages(messages: SlackMessage[]): Promise<SlackMessage[]> {
    // Collect all unique user IDs
    const userIds = new Set<string>();
    for (const msg of messages) {
      if (msg.user) userIds.add(msg.user);
      // Also find user mentions in text
      const mentions = msg.text.match(/<@(U[A-Z0-9]+)>/g) || [];
      for (const mention of mentions) {
        const id = mention.match(/<@(U[A-Z0-9]+)>/)?.[1];
        if (id) userIds.add(id);
      }
    }

    // Resolve all users (with rate limiting)
    console.log(`  Resolving ${userIds.size} user IDs...`);
    for (const userId of userIds) {
      if (!this.userCache.has(userId)) {
        await this.resolveUser(userId);
        await sleep(100); // Small delay to avoid rate limits
      }
    }

    // Replace user IDs with names in messages
    return messages.map((msg) => {
      let text = msg.text;
      // Replace <@UXXXX> mentions with @RealName
      text = text.replace(/<@(U[A-Z0-9]+)>/g, (_, userId) => {
        const user = this.userCache.get(userId);
        return `@${user?.real_name || user?.name || userId}`;
      });

      const user = this.userCache.get(msg.user);
      return {
        ...msg,
        text,
        user: user?.real_name || user?.name || msg.user,
      };
    });
  }

  /**
   * Format messages for the prompt
   */
  private formatMessagesForPrompt(messages: SlackMessage[]): string {
    return messages
      .filter((m) => m.text && m.text.trim())
      .map((m) => {
        const time = new Date(parseFloat(m.ts) * 1000).toISOString().slice(11, 16);
        return `[${time}] @${m.user}: ${m.text}`;
      })
      .join('\n');
  }

  /**
   * Call CLI runner for summarization
   * Uses the simple prompt() method - no session tracking, no tools
   */
  private async callClaude(prompt: string): Promise<string> {
    return this.runner.prompt(prompt, {
      model: this.model,
      timeoutMs: this.timeoutMs,
    });
  }

  /**
   * Summarize incident messages - returns markdown directly
   */
  async summarizeIncident(messages: SlackMessage[]): Promise<ExtendedIncidentSummary> {
    if (messages.length === 0) {
      return {
        title: 'Empty incident',
        summary: 'No messages found in this incident channel.',
        errorPatterns: [],
        resolution: undefined,
        keyMessages: [],
      };
    }

    // Pre-extract structured data from raw messages (before user resolution changes IDs)
    const linearTicket = extractLinearTicket(messages);
    const severity = extractSeverity(messages);

    // Resolve user IDs to names
    const enrichedMessages = await this.resolveUsersInMessages(messages);

    // Extract IC after user resolution
    const incidentCommander = extractIncidentCommander(enrichedMessages, this.userCache);

    const prompt = INCIDENT_PROMPT + this.formatMessagesForPrompt(enrichedMessages);

    try {
      console.log(`  Summarizing ${messages.length} messages with Claude...`);
      const markdown = await this.callClaude(prompt);
      console.log(`  Claude response length: ${markdown.length}`);

      // Extract structured data from markdown
      const title = extractTitle(markdown);
      const summary = extractSection(markdown, 'Summary') || 'No summary available.';
      const impact = extractSection(markdown, 'Impact');
      const rootCause = extractSection(markdown, 'Root Cause');
      const resolution = extractSection(markdown, 'Resolution');
      const errorPatterns = extractBulletPoints(extractSection(markdown, 'Error Patterns'));
      const keyMessages = extractBlockquotes(extractSection(markdown, 'Key Messages'));
      const peopleInvolved = extractPeopleInvolved(extractSection(markdown, 'People Involved'), this.userCache);
      const status = detectStatus(markdown);

      // Enrich with Linear ticket status if available
      let linearStatus: LinearTicketStatus | undefined;
      if (linearTicket) {
        linearStatus = await this.enrichLinearTicket(linearTicket);
      }

      return {
        title,
        summary,
        linearTicket,
        linearStatus,
        severity,
        incidentCommander,
        status,
        rootCause,
        impact,
        errorPatterns,
        resolution,
        keyMessages,
        peopleInvolved,
        markdown, // Include full markdown for direct file writing
      };
    } catch (err) {
      console.error(`  Summarization failed: ${(err as Error).message}`);
      return {
        title: 'Incident summary unavailable',
        summary: `Failed to generate summary: ${(err as Error).message}`,
        linearTicket,
        severity,
        incidentCommander,
        errorPatterns: [],
        resolution: undefined,
        keyMessages: enrichedMessages.slice(0, 3).map((m) => `@${m.user}: ${m.text}`),
      };
    }
  }

  /**
   * Summarize a thread (for non-incident channels)
   */
  async summarizeThread(
    messages: SlackMessage[],
    _channelName: string
  ): Promise<{
    /** If true, this thread should not be stored (low value) */
    skip: boolean;
    /** Reason for skipping (if skip is true) */
    skipReason?: string;
    /** Thread category classification */
    category?: ThreadCategory;
    title: string;
    summary: string;
    topic: string;
    keyPoints: string[];
    people: string[];
    /** Key people with user IDs for @ mentions */
    keyPeople: ThreadPerson[];
    actionItems: string[];
    keyMessages: string[];
    markdown?: string;
  }> {
    if (messages.length === 0) {
      return {
        skip: true,
        skipReason: 'empty thread',
        title: 'Empty thread',
        summary: 'No messages found.',
        topic: '',
        keyPoints: [],
        people: [],
        keyPeople: [],
        actionItems: [],
        keyMessages: [],
      };
    }

    // Resolve user IDs to names
    const enrichedMessages = await this.resolveUsersInMessages(messages);
    const prompt = THREAD_SUMMARY_PROMPT + this.formatMessagesForPrompt(enrichedMessages);

    try {
      console.log(`  Summarizing thread with ${messages.length} messages...`);
      const response = await this.callClaude(prompt);

      // Check if LLM says to skip this thread
      if (response.trim().toUpperCase().startsWith('SKIP:')) {
        const skipReason = response.trim().substring(5).trim();
        console.log(`  LLM says skip: ${skipReason}`);
        return {
          skip: true,
          skipReason,
          title: 'Skipped',
          summary: skipReason,
          topic: '',
          keyPoints: [],
          people: [],
          keyPeople: [],
          actionItems: [],
          keyMessages: [],
        };
      }

      // Extract category from first line (Category: xxx)
      let category: ThreadCategory | undefined;
      let markdown = response;
      const categoryMatch = response.match(/^Category:\s*(\w+)/im);
      if (categoryMatch) {
        const rawCategory = categoryMatch[1].toLowerCase();
        const validCategories: ThreadCategory[] = [
          'question', 'debugging', 'discussion', 'decision',
          'announcement', 'feedback', 'status_update', 'feature_request',
          'product', 'design', 'process'
        ];
        if (validCategories.includes(rawCategory as ThreadCategory)) {
          category = rawCategory as ThreadCategory;
        }
        // Remove the category line from markdown
        markdown = response.replace(/^Category:\s*\w+\s*\n?/im, '').trim();
      }

      // Extract structured data from markdown
      const title = extractTitle(markdown);
      const summary = extractSection(markdown, 'Summary') || 'No summary available.';
      const topic = extractSection(markdown, 'Topic') || '';
      const keyPoints = extractBulletPoints(extractSection(markdown, 'Key Points'));
      const actionItems = extractBulletPoints(extractSection(markdown, 'Action Items'));
      const keyMessages = extractBlockquotes(extractSection(markdown, 'Key Messages'));

      // Extract people from the messages (names for backwards compat)
      const people = [...new Set(enrichedMessages.map(m => m.user))];

      // Build keyPeople with user IDs from cache
      const keyPeople: ThreadPerson[] = [];
      const seenUserIds = new Set<string>();
      for (const msg of messages) {
        if (msg.user && !seenUserIds.has(msg.user)) {
          seenUserIds.add(msg.user);
          const userInfo = this.userCache.get(msg.user);
          keyPeople.push({
            name: userInfo?.real_name || userInfo?.name || msg.user,
            user_id: msg.user,
          });
        }
      }

      return {
        skip: false,
        category,
        title,
        summary,
        topic,
        keyPoints,
        people,
        keyPeople,
        actionItems,
        keyMessages,
        markdown,
      };
    } catch (err) {
      console.error(`  Thread summarization failed: ${(err as Error).message}`);
      return {
        skip: false, // Don't skip on error - let it through with partial data
        title: 'Thread summary unavailable',
        summary: `Failed to generate summary: ${(err as Error).message}`,
        topic: '',
        keyPoints: [],
        people: [],
        keyPeople: [],
        actionItems: [],
        keyMessages: enrichedMessages.slice(0, 3).map((m) => `@${m.user}: ${m.text}`),
      };
    }
  }

  /**
   * Summarize investigation messages
   */
  async summarizeInvestigation(messages: SlackMessage[]): Promise<InvestigationSummary & { markdown?: string }> {
    if (messages.length === 0) {
      return {
        title: 'Empty investigation',
        question: 'No question found.',
        findings: [],
        filesExamined: [],
      };
    }

    // Resolve user IDs to names
    const enrichedMessages = await this.resolveUsersInMessages(messages);
    const prompt = INVESTIGATION_PROMPT + this.formatMessagesForPrompt(enrichedMessages);

    try {
      const markdown = await this.callClaude(prompt);

      // Extract structured data from markdown
      const title = extractTitle(markdown);
      const question = extractSection(markdown, 'Question') || messages[0]?.text || 'No question found.';
      const findings = extractBulletPoints(extractSection(markdown, 'Findings'));
      const filesExamined = extractBulletPoints(extractSection(markdown, 'Files Examined'));

      return {
        title,
        question,
        findings,
        filesExamined,
        markdown,
      };
    } catch (err) {
      return {
        title: 'Investigation summary unavailable',
        question: messages[0]?.text || 'No question found.',
        findings: [`Failed to generate summary: ${(err as Error).message}`],
        filesExamined: [],
      };
    }
  }

  /**
   * Get the user cache (for passing to frontmatter)
   */
  getUserCache(): Map<string, UserInfo> {
    return this.userCache;
  }
}

/**
 * Create a summarizer with default options
 */
export function createSummarizer(options?: SummarizerOptions): Summarizer {
  return new Summarizer(options);
}

// Legacy export for backwards compatibility
export type OllamaClient = never;
