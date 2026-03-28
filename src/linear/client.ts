/**
 * Linear API Client
 *
 * Direct GraphQL calls to Linear API for ticket management.
 * API Docs: https://linear.app/developers
 */

export interface LinearTicket {
  id: string;           // Linear ticket UUID
  identifier: string;   // e.g., "ENG-1234"
  title: string;
  description?: string;
  state: {
    id: string;
    name: string;
  };
  url: string;
  team: {
    id: string;
    key: string;
    name: string;
  };
  priority: number;
  createdAt: string;
  updatedAt: string;
}

export interface LinearTeam {
  id: string;
  key: string;
  name: string;
}

export interface LinearState {
  id: string;
  name: string;
  type: string;  // 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled'
}

export interface CreateTicketInput {
  title: string;
  description?: string;
  teamId: string;
  priority?: number;  // 0 = no priority, 1 = urgent, 2 = high, 3 = normal, 4 = low
  labelIds?: string[];
  stateId?: string;
}

export interface LinearClientConfig {
  apiKey: string;
  baseUrl?: string;
}

export class LinearClient {
  private apiKey: string;
  private baseUrl: string;

  constructor(config: LinearClientConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl || 'https://api.linear.app/graphql';
  }

  /**
   * Execute a GraphQL query/mutation
   */
  private async query<T>(query: string, variables?: Record<string, any>): Promise<T> {
    const response = await fetch(this.baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': this.apiKey,
      },
      body: JSON.stringify({ query, variables }),
    });

    if (!response.ok) {
      let body = '';
      try {
        body = await response.text();
      } catch { /* ignore */ }
      throw new Error(
        `Linear API error: ${response.status} ${response.statusText}${body ? ` — ${body.slice(0, 500)}` : ''}`,
      );
    }

    const result = await response.json() as { data?: T; errors?: any[] };

    if (result.errors) {
      throw new Error(`Linear GraphQL error: ${JSON.stringify(result.errors)}`);
    }

    return result.data as T;
  }

  /**
   * Create a new ticket (issue)
   */
  async createTicket(input: CreateTicketInput): Promise<LinearTicket> {
    const mutation = `
      mutation CreateIssue($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue {
            id
            identifier
            title
            description
            url
            priority
            createdAt
            updatedAt
            state {
              id
              name
            }
            team {
              id
              key
              name
            }
          }
        }
      }
    `;

    const result = await this.query<{
      issueCreate: {
        success: boolean;
        issue: LinearTicket;
      };
    }>(mutation, {
      input: {
        title: input.title,
        description: input.description,
        teamId: input.teamId,
        priority: input.priority,
        labelIds: input.labelIds,
        stateId: input.stateId,
      },
    });

    if (!result.issueCreate.success) {
      throw new Error('Failed to create Linear ticket');
    }

    return result.issueCreate.issue;
  }

  /**
   * Get a ticket by ID or identifier
   */
  async getTicket(idOrIdentifier: string): Promise<LinearTicket | null> {
    // Try by identifier first (e.g., "ENG-123")
    const query = `
      query GetIssue($id: String!) {
        issue(id: $id) {
          id
          identifier
          title
          description
          url
          priority
          createdAt
          updatedAt
          state {
            id
            name
          }
          team {
            id
            key
            name
          }
        }
      }
    `;

    try {
      const result = await this.query<{ issue: LinearTicket | null }>(query, { id: idOrIdentifier });
      return result.issue;
    } catch {
      // If not found by UUID, try looking up by identifier (e.g. "ROB-123")
      return this.findTicketByIdentifier(idOrIdentifier);
    }
  }

  /**
   * Search for tickets by description content.
   * Uses the issues(filter: ...) query since issueSearch is deprecated.
   */
  async searchTicketsByDescription(
    descriptionContains: string,
    teamKey?: string,
    limit: number = 10,
  ): Promise<LinearTicket[]> {
    const filter: Record<string, unknown> = {
      description: { contains: descriptionContains },
    };
    if (teamKey) {
      filter.team = { key: { eqIgnoreCase: teamKey } };
    }

    const query = `
      query SearchIssuesByDescription($filter: IssueFilter!, $first: Int) {
        issues(filter: $filter, first: $first) {
          nodes {
            id
            identifier
            title
            description
            url
            priority
            createdAt
            updatedAt
            state {
              id
              name
            }
            team {
              id
              key
              name
            }
          }
        }
      }
    `;

    const result = await this.query<{
      issues: { nodes: LinearTicket[] };
    }>(query, { filter, first: limit });

    return result.issues.nodes;
  }

  /**
   * Update ticket status
   */
  async updateTicketStatus(ticketId: string, stateId: string): Promise<void> {
    const mutation = `
      mutation UpdateIssueState($id: String!, $stateId: String!) {
        issueUpdate(id: $id, input: { stateId: $stateId }) {
          success
        }
      }
    `;

    const result = await this.query<{
      issueUpdate: { success: boolean };
    }>(mutation, { id: ticketId, stateId });

    if (!result.issueUpdate.success) {
      throw new Error('Failed to update ticket status');
    }
  }

  /**
   * Add a comment to a ticket
   */
  async addComment(ticketId: string, body: string): Promise<void> {
    const mutation = `
      mutation CreateComment($issueId: String!, $body: String!) {
        commentCreate(input: { issueId: $issueId, body: $body }) {
          success
        }
      }
    `;

    const result = await this.query<{
      commentCreate: { success: boolean };
    }>(mutation, { issueId: ticketId, body });

    if (!result.commentCreate.success) {
      throw new Error('Failed to add comment');
    }
  }

  /**
   * Get all teams
   */
  async getTeams(): Promise<LinearTeam[]> {
    const query = `
      query GetTeams {
        teams {
          nodes {
            id
            key
            name
          }
        }
      }
    `;

    const result = await this.query<{
      teams: { nodes: LinearTeam[] };
    }>(query);

    return result.teams.nodes;
  }

  /**
   * Get workflow states for a team
   */
  async getStates(teamId: string): Promise<LinearState[]> {
    const query = `
      query GetStates($teamId: String!) {
        team(id: $teamId) {
          states {
            nodes {
              id
              name
              type
            }
          }
        }
      }
    `;

    const result = await this.query<{
      team: { states: { nodes: LinearState[] } };
    }>(query, { teamId });

    return result.team.states.nodes;
  }

  /**
   * Find a state by name for a team
   */
  async findStateByName(teamId: string, stateName: string): Promise<LinearState | null> {
    const states = await this.getStates(teamId);
    return states.find(s => s.name.toLowerCase() === stateName.toLowerCase()) || null;
  }

  /**
   * Update ticket with multiple fields
   */
  async updateTicket(ticketId: string, updates: {
    title?: string;
    description?: string;
    stateId?: string;
    priority?: number;
  }): Promise<void> {
    const mutation = `
      mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
        }
      }
    `;

    const result = await this.query<{
      issueUpdate: { success: boolean };
    }>(mutation, { id: ticketId, input: updates });

    if (!result.issueUpdate.success) {
      throw new Error('Failed to update ticket');
    }
  }

  /**
   * Find a ticket by its identifier (e.g., "IRB-408")
   */
  async findTicketByIdentifier(identifier: string): Promise<LinearTicket | null> {
    try {
      // Use the issues query with filter instead of deprecated issueSearch
      const query = `
        query GetIssueByIdentifier($filter: IssueFilter!) {
          issues(filter: $filter, first: 1) {
            nodes {
              id
              identifier
              title
              description
              url
              priority
              createdAt
              updatedAt
              state {
                id
                name
              }
              team {
                id
                key
                name
              }
            }
          }
        }
      `;

      // Parse identifier to get team key and number (e.g., "IRB-408" -> team "IRB", number 408)
      const match = identifier.match(/^([A-Z]+)-(\d+)$/);
      if (!match) {
        console.warn(`[Linear] Invalid identifier format: ${identifier}`);
        return null;
      }

      const [, teamKey, numberStr] = match;
      const number = parseInt(numberStr, 10);

      const result = await this.query<{
        issues: { nodes: LinearTicket[] };
      }>(query, {
        filter: {
          team: { key: { eq: teamKey } },
          number: { eq: number },
        },
      });

      return result.issues.nodes[0] || null;
    } catch (error) {
      console.warn(`[Linear] Failed to find ticket ${identifier}: ${error}`);
      return null;
    }
  }

  /**
   * Find a state by type for a team (e.g., "canceled", "completed")
   */
  async findStateByType(teamId: string, stateType: string): Promise<LinearState | null> {
    const states = await this.getStates(teamId);
    return states.find(s => s.type === stateType) || null;
  }

  /**
   * Cancel a ticket by moving it to a canceled state
   */
  async cancelTicket(ticketId: string): Promise<boolean> {
    try {
      // First get the ticket to find its team
      const ticketQuery = `
        query GetTicket($id: String!) {
          issue(id: $id) {
            id
            team {
              id
            }
          }
        }
      `;

      const ticketResult = await this.query<{
        issue: { id: string; team: { id: string } };
      }>(ticketQuery, { id: ticketId });

      const teamId = ticketResult.issue.team.id;

      // Find a canceled state for this team (by type, not name)
      // Teams may use different names like "Canceled", "Invalid", "Won't Do", etc.
      const canceledState = await this.findStateByType(teamId, 'canceled');
      if (!canceledState) {
        console.warn(`[Linear] Could not find canceled state for team ${teamId}`);
        return false;
      }

      // Update the ticket to the canceled state
      await this.updateTicket(ticketId, { stateId: canceledState.id });
      console.log(`[Linear] Ticket ${ticketId} moved to ${canceledState.name} state`);
      return true;
    } catch (error) {
      console.warn(`[Linear] Failed to cancel ticket: ${error}`);
      return false;
    }
  }
}

// Singleton instance
let linearClient: LinearClient | null = null;

export function getLinearClient(apiKey?: string): LinearClient {
  if (!linearClient) {
    const key = apiKey || process.env.LINEAR_API_KEY;
    if (!key) {
      throw new Error('LINEAR_API_KEY not configured');
    }
    linearClient = new LinearClient({ apiKey: key });
  }
  return linearClient;
}
