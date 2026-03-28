/**
 * Linear Integration for Error Patrol
 *
 * Wraps the existing LinearClient for the GitHub Action context:
 *   - Creates investigation tickets with error metadata
 *   - Moves tickets through the workflow: Created → In Review → Human Gate
 *   - Generates branch names from ticket identifiers
 *   - Searches for existing tickets by fingerprint (for deduplication)
 *
 * Linear is always required — every investigation creates a ticket.
 */

import { LinearClient, getLinearClient, type LinearTeam, type LinearTicket } from '../linear';
import { ActionConfig, DatadogError } from './types';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LinearInvestigationTicket {
  id: string;          // Linear UUID
  identifier: string;  // e.g. "ROB-456"
  url: string;         // e.g. "https://linear.app/fanaticscollect/issue/ROB-456"
}

// ---------------------------------------------------------------------------
// Team resolution (cached per run)
// ---------------------------------------------------------------------------

let cachedTeamId: string | null = null;
let cachedTeamKey: string | null = null;

/**
 * Resolve a team key (e.g. "ROB") to a team ID. Cached for the lifetime of
 * the process so we only hit the Linear API once per GHA run.
 */
export async function resolveLinearTeamId(
  teamKey: string,
  client?: LinearClient,
): Promise<string> {
  if (cachedTeamId && cachedTeamKey === teamKey) return cachedTeamId;

  const linear = client || getLinearClient();
  const teams = await linear.getTeams();
  const team = teams.find(
    (t: LinearTeam) => t.key.toUpperCase() === teamKey.toUpperCase(),
  );
  if (!team) {
    throw new Error(
      `Linear team with key "${teamKey}" not found. Available teams: ${teams.map((t: LinearTeam) => t.key).join(', ')}`,
    );
  }

  cachedTeamId = team.id;
  cachedTeamKey = teamKey;
  return team.id;
}

/** Reset cached team (for testing) */
export function resetTeamCache(): void {
  cachedTeamId = null;
  cachedTeamKey = null;
}

// ---------------------------------------------------------------------------
// Ticket creation
// ---------------------------------------------------------------------------

/**
 * Build the description body for a Linear ticket from a Datadog error.
 * Embeds the fingerprint for deduplication searching.
 */
function buildTicketDescription(error: DatadogError, config: ActionConfig): string {
  // Sanitize error title for use in description markdown
  const safeTitle = error.title.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();

  const lines: string[] = [
    `<!-- agent0-error-id: ${error.fingerprint} -->`,
    '',
    '## Datadog Error',
    '',
    `**Error**: \`${safeTitle}\``,
    `**Service**: ${error.service}`,
    `**Occurrences**: ${error.count} in the last ${config.timeWindowHours}h`,
    `**First seen**: ${error.firstSeen}`,
    `**Last seen**: ${error.lastSeen}`,
  ];

  if (error.errorTrackingUrl) {
    lines.push(`**Datadog**: [View in Datadog](${error.errorTrackingUrl})`);
  }

  if (error.stackTrace) {
    lines.push('', '### Stack Trace', '```', error.stackTrace.slice(0, 2000), '```');
  }

  lines.push(
    '',
    '---',
    '_Created by Agent0 Error Patrol. Investigation in progress._',
  );

  return lines.join('\n');
}

/**
 * Create a Linear ticket for a Datadog error investigation.
 * The ticket starts in the default (backlog/unstarted) state.
 */
export async function createInvestigationTicket(
  error: DatadogError,
  config: ActionConfig,
  client?: LinearClient,
): Promise<LinearInvestigationTicket> {
  const linear = client || getLinearClient(config.linearApiKey);
  const teamId = await resolveLinearTeamId(config.linearTeamKey, linear);

  // Sanitize: strip newlines/control chars, collapse whitespace, truncate
  const rawTitle = `[Error Patrol] ${error.title}`
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const title = rawTitle.slice(0, 200);
  const description = buildTicketDescription(error, config);

  const ticket = await linear.createTicket({
    title,
    description,
    teamId,
    priority: 3, // Normal priority
  });

  console.log(`[Linear] Created ticket ${ticket.identifier}: ${ticket.url}`);

  return {
    id: ticket.id,
    identifier: ticket.identifier,
    url: ticket.url,
  };
}

// ---------------------------------------------------------------------------
// Ticket state transitions
// ---------------------------------------------------------------------------

/**
 * Move a ticket to "In Review" state.
 * Used when: a fix PR is created, OR the agent is blocked and needs human help.
 */
export async function moveTicketToInReview(
  ticketId: string,
  teamKey: string,
  client?: LinearClient,
): Promise<void> {
  const linear = client || getLinearClient();
  const teamId = await resolveLinearTeamId(teamKey, linear);

  const state = await linear.findStateByName(teamId, 'In Review');
  if (!state) {
    console.warn(`[Linear] Could not find "In Review" state for team ${teamKey}`);
    return;
  }

  await linear.updateTicketStatus(ticketId, state.id);
  console.log(`[Linear] Ticket ${ticketId} moved to "In Review"`);
}

/**
 * Move a ticket to "Done" state.
 * Used when: the fix PR has been merged and deployed.
 */
export async function moveTicketToDone(
  ticketId: string,
  teamKey: string,
  client?: LinearClient,
): Promise<void> {
  const linear = client || getLinearClient();
  const teamId = await resolveLinearTeamId(teamKey, linear);

  const state = await linear.findStateByName(teamId, 'Done');
  if (!state) {
    console.warn(`[Linear] Could not find "Done" state for team ${teamKey}`);
    return;
  }

  await linear.updateTicketStatus(ticketId, state.id);
  console.log(`[Linear] Ticket ${ticketId} moved to "Done"`);
}

/**
 * Move a ticket to "Human Gate" state.
 * Used when: all review comments have been addressed and the PR is ready for
 * human approval.
 */
export async function moveTicketToHumanGate(
  ticketId: string,
  teamKey: string,
  client?: LinearClient,
): Promise<void> {
  const linear = client || getLinearClient();
  const teamId = await resolveLinearTeamId(teamKey, linear);

  const state = await linear.findStateByName(teamId, 'Human Gate');
  if (!state) {
    console.warn(`[Linear] Could not find "Human Gate" state for team ${teamKey}`);
    return;
  }

  await linear.updateTicketStatus(ticketId, state.id);
  console.log(`[Linear] Ticket ${ticketId} moved to "Human Gate"`);
}

// ---------------------------------------------------------------------------
// Ticket updates
// ---------------------------------------------------------------------------

/**
 * Add a comment linking the created PR to the ticket, then move to "In Review".
 */
export async function updateTicketWithPR(
  ticketId: string,
  prNumber: number,
  prUrl: string,
  teamKey: string,
  client?: LinearClient,
): Promise<void> {
  const linear = client || getLinearClient();

  await linear.addComment(
    ticketId,
    `Fix PR created: [#${prNumber}](${prUrl})\n\nMoving to "In Review" for human review.`,
  );

  await moveTicketToInReview(ticketId, teamKey, linear);
}

/**
 * Update the ticket with investigation findings when the agent is blocked,
 * then move to "In Review" for human attention.
 */
export async function updateTicketAsBlocked(
  ticketId: string,
  findings: string,
  teamKey: string,
  client?: LinearClient,
): Promise<void> {
  const linear = client || getLinearClient();

  await linear.addComment(
    ticketId,
    `## Investigation Findings\n\nAgent0 was unable to create a fix for this error.\n\n${findings}`,
  );

  await moveTicketToInReview(ticketId, teamKey, linear);
  console.log(`[Linear] Ticket ${ticketId} updated with findings and moved to "In Review"`);
}

// ---------------------------------------------------------------------------
// Branch naming
// ---------------------------------------------------------------------------

/**
 * Generate a branch name from a Linear ticket identifier and error title.
 *
 * Format: agent0/{ticket-id}-{kebab-case-description}
 * Example: agent0/rob-456-fix-stream-io-400-error
 *
 * Max length: 70 characters (to stay within git branch name limits).
 */
export function buildLinearBranchName(
  ticketIdentifier: string,
  errorTitle: string,
): string {
  const prefix = `agent0/${ticketIdentifier.toLowerCase()}-`;

  // Convert title to kebab-case slug
  const slug = errorTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  const maxSlugLength = 70 - prefix.length;
  const trimmedSlug = slug.slice(0, maxSlugLength).replace(/-$/, '');

  return `${prefix}${trimmedSlug}`;
}

// ---------------------------------------------------------------------------
// Fingerprint search (for deduplication)
// ---------------------------------------------------------------------------

/**
 * Search Linear tickets for an existing investigation of this error.
 * Looks for the fingerprint marker in ticket descriptions.
 *
 * Returns the matching ticket if found, null otherwise.
 */
export async function searchTicketByFingerprint(
  fingerprint: string,
  teamKey: string,
  client?: LinearClient,
): Promise<LinearTicket | null> {
  const linear = client || getLinearClient();

  try {
    // Search by the fingerprint marker embedded in ticket descriptions
    const tickets = await linear.searchTicketsByDescription(
      `agent0-error-id: ${fingerprint}`,
      teamKey,
      5,
    );

    if (tickets.length > 0) {
      console.log(`[Linear] Found existing ticket ${tickets[0].identifier} for fingerprint ${fingerprint}`);
      return tickets[0];
    }
  } catch (err) {
    console.warn(`[Linear] Failed to search tickets for fingerprint ${fingerprint}:`, err);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Ticket ID extraction from branch names
// ---------------------------------------------------------------------------

/**
 * Extract a Linear ticket identifier from a branch name.
 * Expects format: agent0/{ticket-id}-{description}
 * e.g. "agent0/rob-456-fix-error" → "ROB-456"
 *
 * Returns null if the branch doesn't match the expected format.
 */
export function extractTicketIdFromBranch(branchName: string): string | null {
  // Match: agent0/{team-key}-{number}-...
  const match = branchName.match(/^agent0\/([a-z]+-\d+)/i);
  if (!match) return null;
  return match[1].toUpperCase(); // "rob-456" → "ROB-456"
}
