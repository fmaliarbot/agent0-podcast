/**
 * Code Change Coordinator
 *
 * Orchestrates multi-repo code changes with Linear ticket integration.
 *
 * Workflow:
 * 1. Receive code change request from Slack
 * 2. Investigate and create implementation plan
 * 3. Write plan to @plans repo and create/update Linear ticket
 * 4. Wait for user approval
 * 5. Create worktrees and spawn child agents in #agent0-coding
 * 6. Coordinate child agents, track PRs
 * 7. Post summary back to original thread
 */

import { v4 as uuidv4 } from 'uuid';
import {
  generateCodingSessionId,
  type AppContext,
  type CodeChangeRequest,
  type CoordinatorSession,
  type CoordinatorStatus,
  type ChildAgentInfo,
  type ChildAgentStatus,
  type LinearTicketInfo,
  type PlanInfo,
  type CoordinatorStatusUpdate,
  type ParallelImplementation,
} from '../nats/types';
import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { getLinearClient, type LinearTicket, type CreateTicketInput } from '../linear';
import { getApplicationFolderFromTeamName } from '../plans';
import { getMultiRepoWorktreeManager, type RepoName, type CodeChangeWorktreeSet } from './multi-repo-worktree-manager';
import {
  findSession,
  findSessionByThread,
  findAllSessions,
  updateSessionMetadata,
} from './session-lookup';
import type { CoordinatorMetadata } from '../nats/types';
import { getMultiModelConfig, type CLIProvider } from './runners';

export interface CodeChangeCoordinatorConfig {
  botId: string;
  linearTeamId?: string;          // Default Linear team for tickets (optional - can be resolved dynamically)
  linearMockMode?: boolean;       // If true, skip actual Linear API calls (for testing)
  codingChannelId: string;        // #agent0-coding channel ID
  onStatusUpdate?: (update: CoordinatorStatusUpdate) => void;
  onSlackPost?: (channel: string, threadTs: string | undefined, text: string, blocks?: any[]) => Promise<{ ts: string }>;
  onSpawnChildAgent?: (session: CoordinatorSession, repo: AppContext, worktreePath: string, threadTs: string, provider?: CLIProvider, codingSessionId?: string) => Promise<string>;
}

// Cached team info from Linear
interface CachedTeam {
  id: string;
  key: string;
  name: string;
}

export class CodeChangeCoordinator {
  private config: CodeChangeCoordinatorConfig;
  // In-memory session state (replaces CoordinatorStateManager)
  // Sessions are persisted to worktree .agent0.json files on approval
  private sessions: Map<string, CoordinatorSession> = new Map();
  private threadToSession: Map<string, string> = new Map(); // threadTs -> sessionId
  private childThreadToSession: Map<string, { sessionId: string; repo: string; provider?: string }> = new Map();
  private worktreeManager = getMultiRepoWorktreeManager();
  private teams: Map<string, CachedTeam> = new Map(); // Keyed by uppercase team key (e.g., "IRB")

  constructor(config: CodeChangeCoordinatorConfig) {
    this.config = config;
  }

  /**
   * Initialize the coordinator
   */
  async initialize(): Promise<void> {
    console.log('[Coordinator] Initializing...');
    await this.worktreeManager.initialize();
    await this.recoverSessionsFromWorktrees();
    await this.loadLinearTeams();
    console.log('[Coordinator] Initialized');
  }

  /**
   * Recover sessions from worktree metadata files on startup
   */
  private async recoverSessionsFromWorktrees(): Promise<void> {
    try {
      const coordinatorResults = await findAllSessions('coordinator');

      for (const result of coordinatorResults) {
        const metadata = result.metadata as CoordinatorMetadata;
        // Reconstruct CoordinatorSession from metadata
        // Note: coordinator shares slackChannel/slackThreadTs with parent investigation
        const session: CoordinatorSession = {
          id: metadata.sessionId,
          investigationId: metadata.parentSessionId,  // Maps to parentSessionId
          botId: metadata.botId,
          status: metadata.status,
          originalChannel: metadata.slackChannel,     // Same as slackChannel
          originalThreadTs: metadata.slackThreadTs,   // Same as slackThreadTs
          slackChannel: metadata.slackChannel,
          slackThreadTs: metadata.slackThreadTs,
          slackUserId: metadata.slackUserId || '',
          slackUserName: metadata.slackUserName || '',
          prompt: '',  // Not stored in metadata
          childAgents: metadata.childSessions?.map((codingSessionId: string) => ({
            repo: 'live-api' as AppContext,  // Will be populated from coding session metadata
            agentId: codingSessionId,
            threadTs: '',
            worktreePath: '',
            branchName: '',
            status: 'pending' as ChildAgentStatus,
          })) || [],
          createdAt: metadata.createdAt,
          ticket: metadata.ticket ? {
            id: metadata.ticket.id,
            identifier: metadata.ticket.identifier,
            url: metadata.ticket.url,
            title: metadata.ticket.title,
          } : undefined,
          plan: metadata.plan ? {
            filePath: '',
            repoUrl: metadata.plan.prUrl || '',
            summary: '',
          } : undefined,
          pendingPlanPrUrl: metadata.pendingPlanPrUrl,
          pendingTicketIdentifier: metadata.pendingTicketIdentifier,
          plansWorktreePath: result.worktreePath,
        };

        this.sessions.set(session.id, session);

        // Restore thread mapping (coordinator uses same thread as investigation)
        if (metadata.slackThreadTs) {
          this.threadToSession.set(metadata.slackThreadTs, session.id);
        }
      }

      if (coordinatorResults.length > 0) {
        console.log(`[Coordinator] Recovered ${coordinatorResults.length} sessions from worktrees`);
      }
    } catch (error) {
      console.warn('[Coordinator] Failed to recover sessions from worktrees:', error);
    }
  }

  /**
   * Load and cache Linear teams
   */
  private async loadLinearTeams(): Promise<void> {
    if (this.config.linearMockMode) {
      console.log('[Coordinator] Linear mock mode enabled - skipping team load');
      // Add mock teams for testing
      this.teams.set('IRB', { id: 'mock-irb', key: 'IRB', name: 'Instant Rips & Breaks' });
      this.teams.set('LBB', { id: 'mock-lbb', key: 'LBB', name: 'Live Breaks & Bidding' });
      this.teams.set('MKT', { id: 'mock-mkt', key: 'MKT', name: 'Marketplace' });
      return;
    }
    try {
      const linear = getLinearClient();
      const teams = await linear.getTeams();
      for (const team of teams) {
        this.teams.set(team.key.toUpperCase(), {
          id: team.id,
          key: team.key,
          name: team.name,
        });
      }
      console.log(`[Coordinator] Loaded ${this.teams.size} Linear teams`);
    } catch (error) {
      console.warn('[Coordinator] Failed to load Linear teams:', error);
      // Continue without teams - will fall back to config.linearTeamId
    }
  }

  /**
   * Resolve team from prompt context
   * Looks for ticket mentions like "IRB-123" and extracts the team key
   */
  resolveTeamFromPrompt(prompt: string): CachedTeam | null {
    // Match ticket patterns like "IRB-123", "LBB-456", etc.
    const ticketMatch = prompt.match(/\b([A-Z]{2,5})-\d+\b/);
    if (ticketMatch) {
      const key = ticketMatch[1].toUpperCase();
      const team = this.teams.get(key);
      if (team) {
        console.log(`[Coordinator] Resolved team from ticket: ${key} -> ${team.name}`);
        return team;
      }
    }
    return null;
  }

  /**
   * Extract a ticket identifier from prompt (e.g., "IRB-123" from "fix IRB-123")
   * Returns the full identifier or null if not found
   */
  extractTicketIdentifier(prompt: string): string | null {
    const ticketMatch = prompt.match(/\b([A-Z]{2,5})-(\d+)\b/);
    return ticketMatch ? ticketMatch[0] : null;
  }

  /**
   * Get the application folder for plans based on team name
   * Delegates to the shared function in plans module
   */
  getApplicationFolderFromTeam(teamName: string): string {
    return getApplicationFolderFromTeamName(teamName);
  }

  /**
   * Get a team by key (e.g., "IRB")
   */
  getTeamByKey(key: string): CachedTeam | undefined {
    return this.teams.get(key.toUpperCase());
  }

  /**
   * Get all cached teams
   */
  getTeams(): CachedTeam[] {
    return Array.from(this.teams.values());
  }

  /**
   * Handle a new code change request
   */
  async handleCodeChangeRequest(request: CodeChangeRequest): Promise<CoordinatorSession> {
    console.log(`[Coordinator] Handling code change request: ${request.id}`);

    // Create coordinator session
    const session: CoordinatorSession = {
      id: request.id,
      investigationId: request.investigationId,  // Link to parent investigation (if code change followed investigation)
      botId: request.botId || this.config.botId,  // Use request's botId (from Slack bot) if available
      status: 'planning',
      originalChannel: request.slackChannel,
      originalThreadTs: request.slackThreadTs,
      slackUserId: request.slackUserId,
      slackUserName: request.slackUserName,
      prompt: request.prompt,
      investigationContext: request.investigationContext,
      ticketTitle: request.ticketTitle,  // Claude-generated ticket title
      ticketDescription: request.ticketDescription,  // Claude-generated ticket description
      plansWorktreePath: request.plansWorktreePath,  // Plans worktree for coding agents to read plan
      childAgents: [],
      createdAt: request.createdAt,
    };

    // Store session in memory
    this.sessions.set(session.id, session);
    // Map thread to session for lookups
    const threadTs = session.originalThreadTs || session.slackThreadTs;
    if (threadTs) {
      this.threadToSession.set(threadTs, session.id);
    }
    console.log(`[Coordinator] Created session ${session.id}`);

    // Post initial status
    await this.postToOriginalThread(session, 'Investigating and creating implementation plan...');

    // Emit status update
    this.emitStatusUpdate(session);

    return session;
  }

  /**
   * Complete the planning phase
   * Called by the investigation agent after analyzing the problem
   */
  async completePlanning(
    sessionId: string,
    plan: {
      text: string;      // Raw markdown plan text
      title: string;     // Plan title for file header
      prUrl?: string;    // PR URL if already created by Claude
      ticketIdentifier?: string;  // Ticket identifier (e.g., IRB-408) if already created
    }
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    console.log(`[Coordinator] Completing planning for session ${sessionId}`);

    // Store pending plan (ticket will be created on approval)
    session.pendingPlan = plan;

    // Store PR URL if provided (for closing on abort)
    if (plan.prUrl) {
      session.pendingPlanPrUrl = plan.prUrl;
    }

    // Store ticket identifier if provided (for canceling on abort)
    if (plan.ticketIdentifier) {
      session.pendingTicketIdentifier = plan.ticketIdentifier;
    }

    // Generate summary for display: ticket identifier + first 200 chars of plan
    const ticketPrefix = plan.ticketIdentifier ? `*${plan.ticketIdentifier}*\n` : '';
    const planPreview = plan.text.substring(0, 200) + (plan.text.length > 200 ? '...' : '');
    session.summary = ticketPrefix + planPreview;

    // Update session status to awaiting_approval
    session.status = 'awaiting_approval';

    // Persist session to worktree so it survives daemon restarts
    // (repos list is empty until approval when child agents are created)
    await this.persistSessionToWorktree(session, []);

    // Emit status update (Slack bot will show approval buttons)
    // Note: ticket and plan will be null - Slack bot should handle this case
    const updatedSession = session;
    this.emitStatusUpdate(updatedSession);

    console.log(`[Coordinator] Plan ready for approval: ${plan.title}`);
  }

  /**
   * Handle user approval
   */
  async handleApproval(sessionId: string, approved: boolean, comment?: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    // Reject duplicate approvals for already-executing sessions
    if (session.status === 'executing') {
      console.log(`[Coordinator] Ignoring duplicate approval for already-executing session ${sessionId}`);
      return;
    }

    if (!approved) {
      // User rejected
      session.status = 'aborted';

      // Persist aborted state
      await this.persistSessionToWorktree(session, []);

      // Cancel Linear ticket if exists (check both approved ticket and pending ticket)
      const linear = getLinearClient();
      if (session.ticket) {
        try {
          await linear.cancelTicket(session.ticket.id);
          console.log(`[Coordinator] Canceled Linear ticket ${session.ticket.identifier}`);
        } catch (error) {
          console.warn(`[Coordinator] Failed to cancel ticket: ${error}`);
          // Still add comment as fallback
          await this.addLinearComment(session.ticket.id, 'Code change aborted by user.');
        }
      } else if (session.pendingTicketIdentifier) {
        // Look up ticket by identifier and cancel it
        try {
          const ticket = await linear.findTicketByIdentifier(session.pendingTicketIdentifier);
          if (ticket) {
            await linear.cancelTicket(ticket.id);
            console.log(`[Coordinator] Canceled Linear ticket ${session.pendingTicketIdentifier}`);
          } else {
            console.warn(`[Coordinator] Could not find ticket ${session.pendingTicketIdentifier} to cancel`);
          }
        } catch (error) {
          console.warn(`[Coordinator] Failed to cancel ticket ${session.pendingTicketIdentifier}: ${error}`);
        }
      }

      // Close the plans PR if exists (check both approved plan and pending plan PR)
      const prUrl = session.plan?.repoUrl || session.pendingPlanPrUrl;
      if (prUrl) {
        try {
          // Extract PR number from URL and close it using gh CLI
          const prMatch = prUrl.match(/\/pull\/(\d+)/);
          if (prMatch) {
            execSync(`gh pr close ${prMatch[1]} --repo fanatics-live/plans --comment "Plan aborted by user"`, {
              stdio: 'pipe',
            });
            console.log(`[Coordinator] Closed plans PR: ${prUrl}`);
          }
        } catch (error) {
          console.warn(`[Coordinator] Failed to close PR: ${error}`);
        }
      }

      await this.postToOriginalThread(session, 'Code change aborted. Linear ticket canceled and PR closed.');

      this.emitStatusUpdate(session);
      return;
    }

    console.log(`[Coordinator] User approved session ${sessionId}`);

    // Set up ticket and plan from Claude's output (Claude creates these via skills)
    if (!session.ticket && session.pendingPlan) {
      console.log(`[Coordinator] Setting up ticket and plan for ${sessionId}`);

      // 1. Get or create Linear ticket
      // Claude should have already created the ticket - look it up by identifier
      const ticketTitle = session.ticketTitle || session.pendingPlan.title;
      const ticket = await this.createOrFindLinearTicket(session, ticketTitle);
      session.ticket = ticket;

      // 2. Use Claude's plan PR URL directly (Claude creates the plan via fan:create-plan skill)
      const planPrUrl = session.pendingPlanPrUrl;
      const planInfo: PlanInfo = {
        filePath: '',  // Not used - Claude manages the file
        repoUrl: planPrUrl || '',
        summary: session.summary || session.pendingPlan.text.substring(0, 200),
      };
      session.plan = planInfo;

      // 3. Update Linear ticket with plan link (if we have one)
      if (planPrUrl) {
        const linearSummary = `**Implementation Plan:** ${planPrUrl}`;
        await this.updateLinearTicketDescription(ticket.id, linearSummary);
      }

      // 4. Post ticket and plan PR link to original thread
      const planLink = planPrUrl
        ? `<${planPrUrl}|View Plan PR>`
        : '(plan created by Claude)';
      await this.postToOriginalThread(
        session,
        `:ticket: *Linear Ticket:* <${ticket.url}|${ticket.identifier}>\n:page_facing_up: *Plan:* ${planLink}`
      );
    }

    // Mark session as approved
    session.status = 'executing';
    session.approvedAt = new Date().toISOString();

    // Emit status update immediately so clients know we're executing
    // (spawning agents takes time, especially with multi-model)
    this.emitStatusUpdate(session);

    // Determine repos to work on
    const repos = this.determineRepos(session);

    // Check if multi-model is enabled
    const multiModelConfig = getMultiModelConfig();
    const providers: CLIProvider[] = multiModelConfig.enabled
      ? multiModelConfig.providers
      : ['claude']; // Default to Claude only

    if (multiModelConfig.enabled) {
      console.log(`[Coordinator] Multi-model enabled: spawning agents for providers: ${providers.join(', ')}`);
    }

    // 2. Post coordinator message to #agent0-coding
    const coordinatorMessage = this.formatCoordinatorMessage(session, repos, providers);
    const coordinatorPost = await this.postToCodingChannel(coordinatorMessage);
    session.codingChannel = this.config.codingChannelId;
    session.coordinatorThreadTs = coordinatorPost.ts;

    // 3. Post acknowledgment to original thread
    const providerInfo = multiModelConfig.enabled
      ? ` with ${providers.join(' & ')}`
      : '';
    await this.postToOriginalThread(
      session,
      `Starting code changes in #agent0-coding${providerInfo}. I'll post a summary here when done.`
    );

    // 4. Create all worktrees in parallel (this is the slow part — 30-60s each)
    type WorktreeTask = { repo: AppContext; provider: string; codingSessionId: string };
    const worktreeTasks: WorktreeTask[] = [];
    for (const repo of repos) {
      for (const provider of providers) {
        const codingSessionId = generateCodingSessionId();
        console.log(`[Coordinator] Generated coding session ID: ${codingSessionId} for ${repo}/${provider}`);
        worktreeTasks.push({ repo, provider, codingSessionId });
      }
    }

    const worktreeResults = await Promise.all(
      worktreeTasks.map(async ({ repo, provider, codingSessionId }) => {
        const codingSessionIdMap = new Map<RepoName, string>([[repo as RepoName, codingSessionId]]);
        const providerMap = new Map<RepoName, 'claude' | 'codex'>([[repo as RepoName, provider as 'claude' | 'codex']]);

        const worktreeSet = await this.worktreeManager.createWorktreeSet({
          coordinatorSessionId: session.id,
          ticketIdentifier: session.ticket!.identifier,
          slug: session.plan?.summary?.substring(0, 30) || 'code-change',
          repos: [repo] as RepoName[],
          codingSessionIds: codingSessionIdMap,
          botId: session.botId,
          providers: providerMap,
        });

        const worktree = worktreeSet.worktrees.get(repo as RepoName);
        return { repo, provider, codingSessionId, worktree };
      })
    );

    // 5. Spawn child agents (sequential — each posts to Slack and starts a process)
    for (const { repo, provider, codingSessionId, worktree } of worktreeResults) {
      if (!worktree) continue;

      // Create child thread in coding channel
      const childMessage = this.formatChildAgentMessage(session, repo, provider);
      const childPost = await this.postToCodingChannel(childMessage);

      // Create child agent info with unique coding session ID
      const childInfo: ChildAgentInfo = {
        repo,
        agentId: codingSessionId,
        threadTs: childPost.ts,
        worktreePath: worktree.path,
        branchName: worktree.branch,
        status: 'pending',
        provider,
      };

      session.childAgents.push(childInfo);
      if (childInfo.threadTs) {
        this.childThreadToSession.set(childInfo.threadTs, { sessionId: codingSessionId, repo, provider });
      }

      // Spawn the child agent
      if (this.config.onSpawnChildAgent) {
        try {
          const agentId = await this.config.onSpawnChildAgent(
            session,
            repo,
            worktree.path,
            childPost.ts,
            provider,
            codingSessionId
          );
          const child = session.childAgents.find(c => c.repo === repo && c.provider === provider);
          if (child) {
            child.agentId = agentId;
            child.status = 'running';
            child.startedAt = new Date().toISOString();
          }
        } catch (error) {
          console.error(`[Coordinator] Failed to spawn ${provider} child agent for ${repo}:`, error);
          const child = session.childAgents.find(c => c.repo === repo && c.provider === provider);
          if (child) {
            child.status = 'failed';
            child.error = String(error);
          }
        }
      }
    }

    // Write coordinator metadata to worktree for persistence
    await this.persistSessionToWorktree(session, repos);

    this.emitStatusUpdate(session);
  }

  /**
   * Handle child agent completion
   */
  async handleChildAgentComplete(params: {
    sessionId: string;
    repo: AppContext;
    success: boolean;
    prUrl?: string;
    error?: string;
    provider?: string;
  }): Promise<void> {
    const { sessionId, repo, success, prUrl, error, provider } = params;
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const providerLabel = provider ? ` [${provider}]` : '';
    console.log(`[Coordinator] Child agent ${repo}${providerLabel} completed for session ${sessionId}`);

    // Update child agent status
    // For multi-model, find by both repo AND provider to avoid updating wrong agent
    const child = session.childAgents.find(c =>
      c.repo === repo && (!provider || c.provider === provider)
    );
    if (child) {
      child.status = success ? 'completed' : 'failed';
      child.completedAt = new Date().toISOString();
      child.prUrl = prUrl;
      child.error = error;
    }

    this.worktreeManager.updateWorktreeStatus({
      coordinatorSessionId: sessionId,
      repo: repo as RepoName,
      status: success ? 'completed' : 'failed',
      prUrl,
    });

    // Check if all child agents are done
    const allDone = session.childAgents.every(
      (c) => c.status === 'completed' || c.status === 'failed'
    );

    if (allDone) {
      await this.completeSession(sessionId);
    } else {
      this.emitStatusUpdate(session);
    }
  }

  /**
   * Complete the entire code change session
   */
  private async completeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    console.log(`[Coordinator] Completing session ${sessionId}`);

    // Generate summary
    const summary = this.generateCompletionSummary(session);
    session.summary = summary;
    session.status = 'completed';
    session.completedAt = new Date().toISOString();

    // Post summary to original thread
    await this.postToOriginalThread(session, summary);

    // Update Linear ticket
    if (session.ticket) {
      const prLinks = session.childAgents
        .filter((c) => c.prUrl)
        .map((c) => `- [${c.repo}](${c.prUrl})`)
        .join('\n');

      const ticketComment = prLinks
        ? `Code changes completed!\n\n**Pull Requests:**\n${prLinks}`
        : 'Code changes completed.';

      await this.addLinearComment(session.ticket.id, ticketComment);
    }

    // Mark worktree set as completed (cleanup will happen after idle timeout)
    this.worktreeManager.markSetCompleted(sessionId);

    this.emitStatusUpdate(session);
  }

  /**
   * Abort a session
   */
  async abortSession(sessionId: string, reason?: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    console.log(`[Coordinator] Aborting session ${sessionId}: ${reason}`);

    session.status = 'aborted';

    await this.postToOriginalThread(
      session,
      `Code change aborted${reason ? `: ${reason}` : '.'}`
    );

    if (session.ticket) {
      await this.addLinearComment(session.ticket.id, `Aborted: ${reason || 'User requested'}`);
    }

    // Clean up worktrees
    await this.worktreeManager.removeWorktreeSet(sessionId);

    this.emitStatusUpdate(session);
  }

  // ==========================================================================
  // Helper Methods
  // ==========================================================================

  /**
   * Look up an existing Linear ticket by identifier
   * Handles both mock mode and real API calls
   */
  private async lookupExistingTicket(identifier: string): Promise<LinearTicket | null> {
    if (this.config.linearMockMode) {
      // Simulate existing ticket in mock mode if team prefix is known
      const teamKey = identifier.split('-')[0];
      if (this.teams.has(teamKey)) {
        console.log(`[Coordinator] Mock mode - simulating existing ticket: ${identifier}`);
        return {
          id: `mock-existing-${identifier.toLowerCase()}`,
          identifier,
          title: `Existing ticket ${identifier}`,
          url: `https://linear.app/mock/issue/${identifier}`,
          state: { id: 'mock-state', name: 'In Progress' },
          team: {
            id: this.teams.get(teamKey)!.id,
            key: teamKey,
            name: this.teams.get(teamKey)!.name,
          },
          priority: 3,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }
      return null;
    }

    try {
      const linear = getLinearClient();
      return await linear.getTicket(identifier);
    } catch (error) {
      console.warn(`[Coordinator] Failed to lookup ticket ${identifier}:`, error);
      return null;
    }
  }

  /**
   * Add a comment to a Linear ticket linking it to this agent0 session
   */
  private async addAgent0SessionComment(ticketId: string, session: CoordinatorSession): Promise<void> {
    const body = [
      '**agent0 session linked to this ticket**',
      '',
      `**Requested by:** ${session.slackUserName}`,
      `**Original prompt:** "${session.prompt.substring(0, 200)}${session.prompt.length > 200 ? '...' : ''}"`,
      `**Session ID:** \`${session.id}\``,
      '',
      'Working on implementation...',
    ].join('\n');

    await this.addLinearComment(ticketId, body);
  }

  /**
   * Create or find a Linear ticket
   * If the user's prompt mentions an existing ticket (e.g., "fix IRB-123"),
   * we look it up and use it instead of creating a new one.
   */
  private async createOrFindLinearTicket(
    session: CoordinatorSession,
    title: string
  ): Promise<LinearTicketInfo> {
    // 1. Check if user referenced an existing ticket (e.g., "fix IRB-123")
    const existingIdentifier = this.extractTicketIdentifier(session.prompt);

    if (existingIdentifier) {
      console.log(`[Coordinator] Found ticket reference: ${existingIdentifier}, attempting lookup`);

      const existingTicket = await this.lookupExistingTicket(existingIdentifier);

      if (existingTicket) {
        console.log(`[Coordinator] Using existing ticket: ${existingTicket.identifier}`);

        // Add comment linking this session to the ticket
        await this.addAgent0SessionComment(existingTicket.id, session);

        // Log the team folder for debugging (Claude uses this for plan file placement)
        const folder = this.getApplicationFolderFromTeam(existingTicket.team.name);
        console.log(`[Coordinator] Team folder: ${folder} (from existing ticket team ${existingTicket.team.name})`);

        return {
          id: existingTicket.id,
          identifier: existingTicket.identifier,
          url: existingTicket.url,
          title: existingTicket.title,
        };
      }

      console.log(`[Coordinator] Ticket ${existingIdentifier} not found, creating new ticket`);
    }

    // 2. Fall back to creating a new ticket
    // Try to resolve team from prompt (e.g., "fix IRB-123")
    const resolvedTeam = this.resolveTeamFromPrompt(session.prompt);

    // Log the team folder for debugging (Claude uses this for plan file placement)
    if (resolvedTeam) {
      const folder = this.getApplicationFolderFromTeam(resolvedTeam.name);
      console.log(`[Coordinator] Team folder: ${folder} (from team ${resolvedTeam.name})`);
    }

    // Mock mode - return fake ticket without calling Linear API
    if (this.config.linearMockMode) {
      const mockTeamKey = resolvedTeam?.key || 'TEST';
      const mockNumber = Math.floor(Math.random() * 9000) + 1000;
      const mockIdentifier = `${mockTeamKey}-${mockNumber}`;
      console.log(`[Coordinator] Mock mode - created new ticket: ${mockIdentifier}`);
      return {
        id: `mock-${session.id}`,
        identifier: mockIdentifier,
        url: `https://linear.app/mock/issue/${mockIdentifier}`,
        title,
      };
    }

    const linear = getLinearClient();

    // Try to determine team in order of preference:
    // 1. Resolved from ticket mention in prompt (e.g., "fix IRB-123")
    // 2. Config default
    // 3. Fallback to IRB (main team for live-api)
    let teamId = resolvedTeam?.id || this.config.linearTeamId;

    if (!teamId) {
      // Fallback to IRB team (default for live-api code changes)
      const irbTeam = this.teams.get('IRB');
      if (irbTeam) {
        teamId = irbTeam.id;
        console.log(`[Coordinator] Using fallback team: IRB (${teamId})`);
      }
    }

    if (!teamId) {
      throw new Error('No Linear team ID available. Either mention a ticket (e.g., IRB-123) or configure linearTeamId.');
    }

    // Prefer Claude-generated ticket description, fall back to investigation context or default
    let description: string;
    if (session.ticketDescription) {
      // Use Claude-generated description (from plan creation flow)
      description = `${session.ticketDescription}\n\n---\n\nRequested by ${session.slackUserName}`;
    } else if (session.investigationContext) {
      // Fall back to raw investigation context
      description = `## Investigation Findings\n\n${session.investigationContext}\n\n---\n\nRequested by ${session.slackUserName}`;
    } else {
      // Default fallback
      description = `Code change request from ${session.slackUserName}\n\nOriginal request: ${session.prompt}`;
    }

    const input: CreateTicketInput = {
      title,
      teamId,
      priority: 3, // Normal
      description,
    };

    const ticket = await linear.createTicket(input);

    return {
      id: ticket.id,
      identifier: ticket.identifier,
      url: ticket.url,
      title: ticket.title,
    };
  }

  /**
   * Update Linear ticket description
   */
  private async updateLinearTicketDescription(ticketId: string, description: string): Promise<void> {
    if (this.config.linearMockMode) {
      console.log(`[Coordinator] Mock mode - would update ticket ${ticketId} description`);
      return;
    }
    try {
      const linear = getLinearClient();
      await linear.updateTicket(ticketId, { description });
    } catch (error) {
      console.error('[Coordinator] Failed to update Linear ticket:', error);
    }
  }

  /**
   * Add comment to Linear ticket
   */
  private async addLinearComment(ticketId: string, body: string): Promise<void> {
    if (this.config.linearMockMode) {
      console.log(`[Coordinator] Mock mode - would add comment to ${ticketId}: ${body.substring(0, 50)}...`);
      return;
    }
    try {
      const linear = getLinearClient();
      await linear.addComment(ticketId, body);
    } catch (error) {
      console.error('[Coordinator] Failed to add Linear comment:', error);
    }
  }

  /**
   * Determine which repos to work on
   */
  private determineRepos(session: CoordinatorSession): AppContext[] {
    // Extract from plan summary or use default
    // In practice, this would be set during planning
    const availableRepos = this.worktreeManager.getAvailableRepos();

    // For now, return live-api as default
    // The planning phase should set this properly
    return ['live-api'] as AppContext[];
  }

  /**
   * Format approval message for original thread
   */
  private formatApprovalMessage(
    session: CoordinatorSession,
    ticket: LinearTicketInfo,
    plan: PlanInfo,
    repos: AppContext[]
  ): string {
    const lines = [
      `*Implementation Plan Ready*`,
      ``,
      `*Linear Ticket:* <${ticket.url}|${ticket.identifier}>`,
    ];

    if (plan.repoUrl) {
      lines.push(`*Full Plan:* <${plan.repoUrl}|View in @plans repo>`);
    }

    lines.push(
      ``,
      `*Summary:*`,
      plan.summary,
      ``,
      `*Repos:* ${repos.join(', ')}`,
      ``,
      `Reply \`go\` to proceed or \`abort\` to cancel.`
    );

    return lines.join('\n');
  }

  /**
   * Format coordinator message for #agent0-coding
   */
  private formatCoordinatorMessage(session: CoordinatorSession, repos: AppContext[], providers?: CLIProvider[]): string {
    const lines = [
      `*${session.ticket?.identifier}:* ${session.ticket?.title || session.prompt.substring(0, 50)}`,
      ``,
      `*Requested by:* <@${session.slackUserId}>`,
      `*Original thread:* <#${session.originalChannel}>`,
      ``,
      `*Repos:* ${repos.join(', ')}`,
    ];

    // Add providers info if multi-model
    if (providers && providers.length > 1) {
      lines.push(`*Providers:* ${providers.join(', ')} (multi-model parallel)`);
    }

    lines.push(``, `Child agent threads will be created below.`);
    return lines.join('\n');
  }

  /**
   * Format child agent message for #agent0-coding
   */
  private formatChildAgentMessage(session: CoordinatorSession, repo: AppContext, provider?: CLIProvider): string {
    const providerLabel = provider ? ` [${provider}]` : '';
    return [
      `*[${repo}]${providerLabel}* ${session.ticket?.identifier || 'Code change'}`,
      ``,
      `Working on ${repo} changes with ${provider || 'claude'}...`,
    ].join('\n');
  }

  /**
   * Generate completion summary
   */
  private generateCompletionSummary(session: CoordinatorSession): string {
    const successful = session.childAgents.filter((c) => c.status === 'completed' && c.prUrl);
    const failed = session.childAgents.filter((c) => c.status === 'failed');

    // Check if multi-model was used
    const providers = [...new Set(session.childAgents.map(c => c.provider).filter(Boolean))];
    const isMultiModel = providers.length > 1;

    // Header reflects actual outcome
    const allFailed = successful.length === 0 && failed.length > 0;
    const header = allFailed ? `*Code Change Failed*` : `*Code Change Complete*`;
    const lines = [header, ``];

    if (session.ticket) {
      lines.push(`*Ticket:* <${session.ticket.url}|${session.ticket.identifier}>`);
    }

    if (successful.length > 0) {
      lines.push(``, `*Pull Requests:*`);
      for (const child of successful) {
        const providerLabel = isMultiModel && child.provider ? ` (${child.provider})` : '';
        lines.push(`- <${child.prUrl}|${child.repo}${providerLabel}>`);
      }
    }

    if (failed.length > 0) {
      lines.push(``, `*Failed:*`);
      for (const child of failed) {
        const providerLabel = isMultiModel && child.provider ? ` [${child.provider}]` : '';
        lines.push(`- ${child.repo}${providerLabel}: ${child.error || 'Unknown error'}`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Post to original thread
   */
  private async postToOriginalThread(session: CoordinatorSession, text: string): Promise<void> {
    if (this.config.onSlackPost) {
      const channel = session.originalChannel || session.slackChannel;
      const threadTs = session.originalThreadTs || session.slackThreadTs;
      if (channel && threadTs) {
        await this.config.onSlackPost(channel, threadTs, text);
      }
    }
  }

  /**
   * Post to #agent0-coding channel
   */
  private async postToCodingChannel(text: string): Promise<{ ts: string }> {
    if (this.config.onSlackPost) {
      return await this.config.onSlackPost(this.config.codingChannelId, undefined, text);
    }
    return { ts: '' };
  }

  /**
   * Emit status update
   */
  private emitStatusUpdate(session: CoordinatorSession): void {
    if (this.config.onStatusUpdate) {
      // Check if multi-model is enabled
      const multiModelConfig = getMultiModelConfig();
      const isMultiModel = multiModelConfig.enabled && session.childAgents.length > 1;

      // Convert child agents to implementations format for multi-model
      const implementations: ParallelImplementation[] | undefined = isMultiModel
        ? session.childAgents.map(agent => ({
            provider: (agent.provider || 'claude') as CLIProvider,
            sessionId: agent.agentId,
            worktreePath: agent.worktreePath,
            branch: agent.branchName,
            status: this.mapChildStatusToImplStatus(agent.status),
            prUrl: agent.prUrl,
            error: agent.error,
          }))
        : undefined;

      this.config.onStatusUpdate({
        coordinatorId: session.id,
        botId: session.botId,
        status: session.status,
        ticket: session.ticket,
        plan: session.plan,
        childAgents: session.childAgents,
        summary: session.summary,
        investigationId: session.investigationId,  // Link back to original investigation
        timestamp: new Date().toISOString(),
        isMultiModel,
        implementations,
      });
    }
  }

  /**
   * Map child agent status to implementation status
   */
  private mapChildStatusToImplStatus(status: ChildAgentStatus): 'pending' | 'running' | 'completed' | 'failed' {
    switch (status) {
      case 'pending': return 'pending';
      case 'running': return 'running';
      case 'completed': return 'completed';
      case 'failed': return 'failed';
      default: return 'pending';
    }
  }

  /**
   * Get session by ID
   */
  getSession(sessionId: string): CoordinatorSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Find session by ID prefix (for replay with short IDs)
   */
  findSessionByPrefix(prefix: string): CoordinatorSession | undefined {
    // Try exact match first
    const exactMatch = this.sessions.get(prefix);
    if (exactMatch) return exactMatch;

    // Then try prefix match
    for (const [id, session] of this.sessions) {
      if (id.startsWith(prefix)) {
        return session;
      }
    }
    return undefined;
  }

  /**
   * Update session fields
   */
  updateSession(sessionId: string, updates: Partial<CoordinatorSession>): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      Object.assign(session, updates);
    }
  }

  /**
   * Get session by thread
   */
  getSessionByThread(threadTs: string): CoordinatorSession | undefined {
    const sessionId = this.threadToSession.get(threadTs);
    return sessionId ? this.sessions.get(sessionId) : undefined;
  }

  /**
   * Get session by investigation ID (for plan modification followups)
   */
  getSessionByInvestigationId(investigationId: string): CoordinatorSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.investigationId === investigationId) {
        return session;
      }
    }
    return undefined;
  }

  /**
   * Re-emit awaiting_approval status for a session
   * Used after plan modification followups to re-show approval buttons
   */
  reEmitAwaitingApproval(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && session.status === 'awaiting_approval') {
      console.log(`[Coordinator] Re-emitting awaiting_approval status for ${sessionId}`);
      this.emitStatusUpdate(session);
    }
  }

  /**
   * Check if a thread belongs to a child agent
   */
  getSessionByChildThread(threadTs: string): { session: CoordinatorSession; repo: string } | undefined {
    const mapping = this.childThreadToSession.get(threadTs);
    if (!mapping) return undefined;

    const session = this.sessions.get(mapping.sessionId);
    return session ? { session, repo: mapping.repo } : undefined;
  }

  /**
   * Get status summary
   */
  getStatus(): {
    total: number;
    byStatus: Record<CoordinatorStatus, number>;
    activeChildAgents: number;
  } {
    const byStatus: Record<string, number> = {
      planning: 0,
      awaiting_approval: 0,
      executing: 0,
      completed: 0,
      aborted: 0,
    };

    let activeChildAgents = 0;

    for (const session of this.sessions.values()) {
      byStatus[session.status]++;
      if (session.status === 'executing') {
        activeChildAgents += session.childAgents.filter((c) => c.status === 'running').length;
      }
    }

    return {
      total: this.sessions.size,
      byStatus: byStatus as Record<CoordinatorStatus, number>,
      activeChildAgents,
    };
  }

  /**
   * Create a replay session (for testing/debugging)
   * This creates a new session with a distinct ID so it gets its own Slack threads
   */
  createReplaySession(session: CoordinatorSession): void {
    this.sessions.set(session.id, session);
    const threadTs = session.originalThreadTs || session.slackThreadTs;
    if (threadTs) {
      this.threadToSession.set(threadTs, session.id);
    }
    console.log(`[Coordinator] Created replay session ${session.id}`);
  }

  /**
   * Persist session metadata to worktree for recovery across restarts
   */
  private async persistSessionToWorktree(session: CoordinatorSession, repos: AppContext[]): Promise<void> {
    // Write coordinator metadata to the plans worktree if available
    if (session.plansWorktreePath) {
      // Extract short ID from session ID
      const shortId = session.id.startsWith('coord-')
        ? session.id.substring(6, 14)
        : session.id.substring(0, 8);

      const metadata: CoordinatorMetadata = {
        type: 'coordinator',
        sessionId: session.id,
        shortId,
        parentSessionId: session.investigationId || '',  // Maps investigationId to parentSessionId
        status: session.status,
        // Coordinator shares thread with investigation
        slackChannel: session.slackChannel || session.originalChannel || '',
        slackThreadTs: session.slackThreadTs || session.originalThreadTs || '',
        botId: session.botId,
        slackUserId: session.slackUserId,
        slackUserName: session.slackUserName,
        ticket: session.ticket ? {
          id: session.ticket.id,
          identifier: session.ticket.identifier,
          url: session.ticket.url,
          title: session.ticket.title,
        } : undefined,
        plan: session.plan ? {
          prUrl: session.plan.repoUrl || undefined,
          branch: undefined,
        } : undefined,
        pendingPlanPrUrl: session.pendingPlanPrUrl,
        pendingTicketIdentifier: session.pendingTicketIdentifier,
        // Store coding session IDs instead of repo names
        childSessions: session.childAgents.map(ca => ca.agentId).filter(Boolean),
        createdAt: session.createdAt,
        lastUsedAt: new Date().toISOString(),
      };

      try {
        fs.writeFileSync(
          path.join(session.plansWorktreePath, '.agent0.json'),
          JSON.stringify(metadata, null, 2)
        );
        console.log(`[Coordinator] Persisted session ${session.id} to ${session.plansWorktreePath}`);
      } catch (error) {
        console.warn(`[Coordinator] Failed to persist session metadata:`, error);
      }
    }
  }

  /**
   * Shutdown
   */
  async shutdown(): Promise<void> {
    // Session state is persisted in worktree .agent0.json files - no need to save
    await this.worktreeManager.shutdown();
    console.log('[Coordinator] Shutdown complete');
  }
}

// Singleton instance
let coordinator: CodeChangeCoordinator | null = null;

export function getCodeChangeCoordinator(config?: CodeChangeCoordinatorConfig): CodeChangeCoordinator {
  if (!coordinator && config) {
    coordinator = new CodeChangeCoordinator(config);
  }
  if (!coordinator) {
    throw new Error('CodeChangeCoordinator not initialized');
  }
  return coordinator;
}

export function initCodeChangeCoordinator(config: CodeChangeCoordinatorConfig): CodeChangeCoordinator {
  coordinator = new CodeChangeCoordinator(config);
  return coordinator;
}
