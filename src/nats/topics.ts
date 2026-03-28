/**
 * NATS Topic Structure for Agent0
 *
 * Supports two modes:
 * 1. Investigation requests (Claude sessions for production debugging)
 * 2. Botnet commands (triggering fanatics-botnet for load testing)
 */

export class Topics {
  /**
   * Investigation Topics (Agent0 specific)
   */

  // New investigation request from Slack
  static investigationRequest(): string {
    return 'agent0.investigation.request';
  }

  // Investigation response (streaming chunks)
  static investigationResponse(id: string): string {
    return `agent0.investigation.${id}.response`;
  }

  // Investigation complete
  static investigationComplete(id: string): string {
    return `agent0.investigation.${id}.complete`;
  }

  // Follow-up question in same investigation
  static investigationFollowup(id: string): string {
    return `agent0.investigation.${id}.followup`;
  }

  // Investigation daemon status
  static investigationStatus(): string {
    return 'agent0.investigation.status';
  }

  // Subscribe to all investigation responses (wildcard)
  static investigationResponsesAll(): string {
    return 'agent0.investigation.*.response';
  }

  // Subscribe to all investigation completions (wildcard)
  static investigationCompleteAll(): string {
    return 'agent0.investigation.*.complete';
  }

  // Subscribe to all follow-up messages (wildcard)
  static investigationFollowupAll(): string {
    return 'agent0.investigation.*.followup';
  }

  /**
   * Daemon Lifecycle Topics
   */

  // Daemon ready announcement (Slack bot waits for this before processing)
  static daemonReady(): string {
    return 'agent0.daemon.ready';
  }

  /**
   * Unified Session Topics
   * These work for both investigations and child agents (coding sessions)
   */

  // Session lookup request (by threadTs, sessionId, or coordinatorId+repo)
  static sessionLookup(): string {
    return 'agent0.session.lookup';
  }

  // Session update request (update .agent0.json metadata)
  static sessionUpdate(): string {
    return 'agent0.session.update';
  }

  // Follow-up message for any session (investigation or coding)
  static sessionFollowup(sessionId: string): string {
    return `agent0.session.${sessionId}.followup`;
  }

  // Subscribe to all session follow-ups (wildcard)
  static sessionFollowupAll(): string {
    return 'agent0.session.*.followup';
  }

  // Session response (streaming chunks) - unified for all session types
  static sessionResponse(sessionId: string): string {
    return `agent0.session.${sessionId}.response`;
  }

  // Subscribe to all session responses (wildcard)
  static sessionResponseAll(): string {
    return 'agent0.session.*.response';
  }

  /**
   * Botnet Bridge Topics (relay to fanatics-botnet)
   */

  // Request to execute a botnet command
  static botnetRequest(): string {
    return 'agent0.botnet.request';
  }

  // Botnet command result
  static botnetResponse(requestId: string): string {
    return `agent0.botnet.${requestId}.response`;
  }

  // Botnet status summary
  static botnetStatus(): string {
    return 'agent0.botnet.status';
  }

  /**
   * Fanatics-botnet native topics (for direct relay)
   * These match the topics in fanatics-botnet/src/nats/topics.ts
   */

  // Broadcast command to all botnet hosts
  static botnetCommandAll(): string {
    return 'botnet.all.command';
  }

  // Command to specific botnet host
  static botnetCommandHost(hostId: number): string {
    return `botnet.host.${hostId}.command`;
  }

  // Discovery request to find active botnet hosts
  static botnetDiscovery(): string {
    return 'botnet.discovery.request';
  }

  // All botnet host responses (wildcard)
  static botnetResponsesAll(): string {
    return 'botnet.host.*.response';
  }

  // Botnet heartbeats
  static botnetHeartbeatAll(): string {
    return 'botnet.host.*.heartbeat';
  }

  /**
   * Slack Bridge Topics
   */

  // Incoming Slack messages (for processing)
  static slackIncoming(): string {
    return 'agent0.slack.incoming';
  }

  // Outgoing Slack messages (to post)
  static slackOutgoing(): string {
    return 'agent0.slack.outgoing';
  }

  // Slack thread updates
  static slackThreadUpdate(threadTs: string): string {
    return `agent0.slack.thread.${threadTs}`;
  }

  /**
   * Code Change Coordinator Topics
   */

  // New code change request from Slack
  static codeChangeRequest(): string {
    return 'agent0.codechange.request';
  }

  // Coordinator status updates (for a specific coordinator)
  static codeChangeCoordinatorStatus(coordinatorId: string): string {
    return `agent0.codechange.${coordinatorId}.coordinator`;
  }

  // Child agent updates (for a specific repo within a coordinator session)
  static codeChangeChildAgent(coordinatorId: string, repo: string): string {
    return `agent0.codechange.${coordinatorId}.${repo}`;
  }

  // User approval/rejection
  static codeChangeApproval(coordinatorId: string): string {
    return `agent0.codechange.${coordinatorId}.approval`;
  }

  // Provider selection (for multi-model mode)
  static codeChangeSelection(coordinatorId: string): string {
    return `agent0.codechange.${coordinatorId}.selection`;
  }

  // Subscribe to all provider selections (wildcard)
  static codeChangeSelectionAll(): string {
    return 'agent0.codechange.*.selection';
  }

  // Subscribe to all coordinator status updates (wildcard)
  static codeChangeCoordinatorStatusAll(): string {
    return 'agent0.codechange.*.coordinator';
  }

  // Subscribe to all child agent updates (wildcard)
  static codeChangeChildAgentAll(): string {
    return 'agent0.codechange.*.*.agent';
  }

  // Child agent streaming response (for posting to #agent0-coding)
  static codeChangeChildAgentResponse(coordinatorId: string, repo: string): string {
    return `agent0.codechange.${coordinatorId}.${repo}.response`;
  }

  // Subscribe to all child agent responses (wildcard)
  static codeChangeChildAgentResponseAll(): string {
    return 'agent0.codechange.*.*.response';
  }

  // Subscribe to all approvals (wildcard)
  static codeChangeApprovalAll(): string {
    return 'agent0.codechange.*.approval';
  }

  /**
   * Memory Service Topics
   */

  // Channel message notification (Slack bot -> Memory service)
  static memoryChannelMessage(): string {
    return 'agent0.memory.channel-message';
  }

  // Investigation complete notification (Daemon -> Memory service)
  static memoryInvestigationComplete(): string {
    return 'agent0.memory.investigation-complete';
  }

  // Memory search request (Slack bot -> Memory service)
  static memorySearchRequest(): string {
    return 'agent0.memory.search-request';
  }

  // Memory search response (Memory service -> Slack bot)
  static memorySearchResponse(requestId: string): string {
    return `agent0.memory.search-response.${requestId}`;
  }

  // Subscribe to all memory search responses (wildcard)
  static memorySearchResponseAll(): string {
    return 'agent0.memory.search-response.*';
  }

  // Daemon memory search (request/reply: daemon -> memory service)
  static memoryDaemonSearch(): string {
    return 'agent0.memory.daemon-search';
  }

  // Read raw Slack chat file (request/reply: daemon -> memory service)
  static memoryReadRaw(): string {
    return 'agent0.memory.read-raw';
  }

  // Classify a "remember X" request as directive vs fact
  static memoryClassify(): string {
    return 'agent0.memory.classify';
  }

  // Sync directives (append/remove/read entries in directives.md)
  static memorySyncDirectives(): string {
    return 'agent0.memory.sync-directives';
  }

  // Trigger QMD refresh after manual memory write
  static memoryRefresh(): string {
    return 'agent0.memory.refresh';
  }

  // Trigger nightly synthesis manually
  static memorySynthesis(): string {
    return 'agent0.memory.synthesis';
  }

  // Trigger lessons extraction from a completed session
  static memoryLessons(): string {
    return 'agent0.memory.lessons';
  }

  // Append a single lesson (real-time, during session)
  static memoryLessonSave(): string {
    return 'agent0.memory.lesson-save';
  }

  // Read a context file from the daemon's /root/.claude/
  static contextFileRead(): string {
    return 'agent0.daemon.context.read';
  }

  // Write a context file on the daemon's /root/.claude/
  static contextFileWrite(): string {
    return 'agent0.daemon.context.write';
  }

  /**
   * Poll Watcher Topics
   */

  // Poll status events (PollWatcher -> Slack bot for message lifecycle)
  static pollStatus(): string {
    return 'agent0.poll.status';
  }

  /**
   * Scheduler Topics
   */

  // Scheduled task trigger (daemon -> Slack bot)
  static scheduledTrigger(): string {
    return 'agent0.scheduled.trigger';
  }

  /**
   * Replay Topics (for testing/debugging)
   */

  // Request to replay a session
  static replayRequest(): string {
    return 'agent0.replay.request';
  }

  /**
   * Admin Topics
   */

  // Set Figma OAuth token (Slack bot -> Daemon)
  static adminSetFigmaToken(): string {
    return 'agent0.admin.set-figma-token';
  }

  // Validate skills — readiness checks (request/reply: Slack bot -> Daemon)
  static skillsValidate(): string {
    return 'agent0.skills.validate';
  }

  // Test skills — integration test via Claude CLI (request/reply: Slack bot -> Daemon)
  static skillsTest(): string {
    return 'agent0.skills.test';
  }

  // List skills (request/reply: Slack bot -> Daemon)
  static skillsList(): string {
    return 'agent0.skills.list';
  }

  // Replay response/status updates
  static replayResponse(replayId: string): string {
    return `agent0.replay.${replayId}.response`;
  }

  // Subscribe to all replay responses (wildcard)
  static replayResponseAll(): string {
    return 'agent0.replay.*.response';
  }
}
