/**
 * Session ID Architecture Tests
 *
 * TDD tests for unified session ID refactor:
 * - Every session (investigation, coordinator, coding) has unique sessionId
 * - Coding sessions link to coordinator as parent
 * - Investigation can have multiple sequential coordinators
 * - Folder naming: investigation-{shortId}, plans-{shortId}, {repo}-coding-{shortId}
 * - On-demand session lookup by thread
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// Mock child_process
vi.mock('child_process', () => ({
  execSync: vi.fn().mockReturnValue(''),
  spawn: vi.fn(),
}));

import { execSync } from 'child_process';
import {
  findSession,
  findSessionByThread,
  findCodingSessions,
  findCodingSessionByThread,
  getSessionsDir,
  updateSessionMetadata,
} from '../daemon/session-lookup';

// Types we'll need (these will be updated in types.ts)
interface InvestigationSessionMetadata {
  sessionId: string;
  type: 'investigation';
  shortId: string;
  botId: string;
  slackChannel: string;
  slackThreadTs: string;
  coordinators: Array<{ sessionId: string; status: 'active' | 'completed' }>;
  activeCoordinatorId: string | null;
  createdAt: string;
  lastUsedAt: string;
}

interface CoordinatorSessionMetadata {
  sessionId: string;
  type: 'coordinator';
  shortId: string;
  parentSessionId: string;
  botId: string;
  slackChannel: string;
  slackThreadTs: string;
  ticket?: { identifier: string; url: string };
  childSessions: string[];
  status: 'planning' | 'executing' | 'completed';
  createdAt: string;
  lastUsedAt: string;
}

interface CodingSessionMetadata {
  sessionId: string;
  type: 'coding';
  shortId: string;
  parentSessionId: string;
  provider: 'claude' | 'codex';
  providerSessionId: string;
  repo: string;
  branch: string;
  slackChannel: string;
  slackThreadTs: string;
  originalChannel: string;
  originalThreadTs: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  prUrl?: string | null;
  createdAt: string;
  lastUsedAt: string;
}

describe('Session ID Architecture', () => {
  let testDir: string;
  let sessionsDir: string;

  beforeEach(() => {
    vi.clearAllMocks();

    // Create temp directory structure
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-id-test-'));
    sessionsDir = path.join(testDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });

    // Set WORKTREE_BASE_PATH so getSessionsDir() returns our test dir
    process.env.WORKTREE_BASE_PATH = testDir;
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
    delete process.env.WORKTREE_BASE_PATH;
  });

  // Helper to create investigation session
  function createInvestigationSession(
    sessionId: string,
    overrides: Partial<InvestigationSessionMetadata> = {}
  ): InvestigationSessionMetadata {
    const shortId = sessionId.substring(0, 8);
    const metadata: InvestigationSessionMetadata = {
      sessionId,
      type: 'investigation',
      shortId,
      botId: 'bot1',
      slackChannel: 'C-ENG',
      slackThreadTs: '1234567890.123',
      coordinators: [],
      activeCoordinatorId: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      ...overrides,
    };

    const folderPath = path.join(sessionsDir, `investigation-${shortId}`);
    fs.mkdirSync(folderPath, { recursive: true });
    fs.writeFileSync(
      path.join(folderPath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    return metadata;
  }

  // Helper to create coordinator session
  function createCoordinatorSession(
    sessionId: string,
    parentSessionId: string,
    overrides: Partial<CoordinatorSessionMetadata> = {}
  ): CoordinatorSessionMetadata {
    const shortId = sessionId.replace('coord-', '').substring(0, 8);
    const metadata: CoordinatorSessionMetadata = {
      sessionId,
      type: 'coordinator',
      shortId,
      parentSessionId,
      botId: 'bot1',
      slackChannel: 'C-ENG',
      slackThreadTs: '1234567890.123', // Same as investigation
      childSessions: [],
      status: 'planning',
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      ...overrides,
    };

    const folderPath = path.join(sessionsDir, `plans-${shortId}`);
    fs.mkdirSync(folderPath, { recursive: true });
    fs.writeFileSync(
      path.join(folderPath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    return metadata;
  }

  // Helper to create coding session
  function createCodingSession(
    sessionId: string,
    parentSessionId: string,
    repo: string,
    provider: 'claude' | 'codex',
    overrides: Partial<CodingSessionMetadata> = {}
  ): CodingSessionMetadata {
    const shortId = sessionId.replace('coding-', '').substring(0, 8);
    const metadata: CodingSessionMetadata = {
      sessionId,
      type: 'coding',
      shortId,
      parentSessionId,
      provider,
      providerSessionId: provider === 'claude' ? sessionId : `codex-${shortId}`,
      repo,
      branch: `agent0/irb-123-fix-bug`,
      slackChannel: 'C-AGENT0-CODING',
      slackThreadTs: `coding-thread-${shortId}`,
      originalChannel: 'C-ENG',
      originalThreadTs: '1234567890.123',
      status: 'running',
      prUrl: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      ...overrides,
    };

    const folderPath = path.join(sessionsDir, `${repo}-coding-${shortId}`);
    fs.mkdirSync(folderPath, { recursive: true });
    fs.writeFileSync(
      path.join(folderPath, '.agent0.json'),
      JSON.stringify(metadata, null, 2)
    );

    return metadata;
  }

  describe('1. Unique Session ID Generation', () => {
    it('investigation gets unique sessionId', async () => {
      const inv = createInvestigationSession('abc12345');
      expect(inv.sessionId).toBe('abc12345');

      const result = await findSession('abc12345');
      expect(result).toBeDefined();
      expect(result?.metadata).toHaveProperty('sessionId', 'abc12345');
    });

    it('coordinator gets unique sessionId different from investigation', async () => {
      const inv = createInvestigationSession('inv00001');
      const coord = createCoordinatorSession('coord-xyz78901', 'inv00001');

      expect(coord.sessionId).toBe('coord-xyz78901');
      expect(coord.sessionId).not.toBe(inv.sessionId);
      expect(coord.parentSessionId).toBe(inv.sessionId);
    });

    it('each coding session gets unique sessionId', async () => {
      createInvestigationSession('inv00002');
      const coord = createCoordinatorSession('coord-aaa11111', 'inv00002');

      const claude = createCodingSession('coding-def67890', coord.sessionId, 'live-api', 'claude');
      const codex = createCodingSession('coding-ghi11111', coord.sessionId, 'live-api', 'codex');

      expect(claude.sessionId).toBe('coding-def67890');
      expect(codex.sessionId).toBe('coding-ghi11111');
      expect(claude.sessionId).not.toBe(codex.sessionId);
    });

    it('multi-model: Claude and Codex have different IDs', async () => {
      createInvestigationSession('inv00003');
      const coord = createCoordinatorSession('coord-bbb22222', 'inv00003');

      const claude = createCodingSession('coding-claude01', coord.sessionId, 'live-api', 'claude');
      const codex = createCodingSession('coding-codex01', coord.sessionId, 'live-api', 'codex');

      // Both link to same coordinator
      expect(claude.parentSessionId).toBe(coord.sessionId);
      expect(codex.parentSessionId).toBe(coord.sessionId);

      // Different IDs
      expect(claude.sessionId).not.toBe(codex.sessionId);

      // Different folders
      const claudeFolder = path.join(sessionsDir, 'live-api-coding-claude01');
      const codexFolder = path.join(sessionsDir, 'live-api-coding-codex01');
      expect(fs.existsSync(claudeFolder)).toBe(true);
      expect(fs.existsSync(codexFolder)).toBe(true);
    });
  });

  describe('2. Session Hierarchy', () => {
    it("coordinator's parentSessionId = investigation's sessionId", () => {
      const inv = createInvestigationSession('parent001');
      const coord = createCoordinatorSession('coord-child01', inv.sessionId);

      expect(coord.parentSessionId).toBe(inv.sessionId);
    });

    it("coding session's parentSessionId = coordinator's sessionId", () => {
      createInvestigationSession('parent002');
      const coord = createCoordinatorSession('coord-parent2', 'parent002');
      const coding = createCodingSession('coding-child02', coord.sessionId, 'live-api', 'claude');

      expect(coding.parentSessionId).toBe(coord.sessionId);
    });

    it("investigation's coordinators array tracks all coordinators", () => {
      const inv = createInvestigationSession('invtrack1', {
        coordinators: [
          { sessionId: 'coord-first01', status: 'completed' },
          { sessionId: 'coord-second1', status: 'active' },
        ],
        activeCoordinatorId: 'coord-second1',
      });

      expect(inv.coordinators).toHaveLength(2);
      expect(inv.coordinators[0].sessionId).toBe('coord-first01');
      expect(inv.coordinators[0].status).toBe('completed');
      expect(inv.coordinators[1].sessionId).toBe('coord-second1');
      expect(inv.coordinators[1].status).toBe('active');
    });

    it("coordinator's childSessions includes coding sessions", () => {
      createInvestigationSession('invchild1');
      const coord = createCoordinatorSession('coord-withkids', 'invchild1', {
        childSessions: ['coding-kid00001', 'coding-kid00002'],
      });

      expect(coord.childSessions).toContain('coding-kid00001');
      expect(coord.childSessions).toContain('coding-kid00002');
    });
  });

  describe('3. Folder Naming', () => {
    it('investigation folder: investigation-{shortId}', () => {
      createInvestigationSession('folderabc');

      const expectedPath = path.join(sessionsDir, 'investigation-folderab');
      expect(fs.existsSync(expectedPath)).toBe(true);
    });

    it('coordinator folder: plans-{shortId}', () => {
      createInvestigationSession('invplans1');
      createCoordinatorSession('coord-planfold', 'invplans1');

      const expectedPath = path.join(sessionsDir, 'plans-planfold');
      expect(fs.existsSync(expectedPath)).toBe(true);
    });

    it('coding folder: {repo}-coding-{shortId}', () => {
      createInvestigationSession('invcoding');
      const coord = createCoordinatorSession('coord-coding1', 'invcoding');
      createCodingSession('coding-repotest', coord.sessionId, 'live-api', 'claude');

      const expectedPath = path.join(sessionsDir, 'live-api-coding-repotest');
      expect(fs.existsSync(expectedPath)).toBe(true);
    });

    it('no provider suffix on coding folders', () => {
      createInvestigationSession('invnosufx');
      const coord = createCoordinatorSession('coord-nosufx1', 'invnosufx');

      createCodingSession('coding-nosuf01', coord.sessionId, 'live-api', 'claude');
      createCodingSession('coding-nosuf02', coord.sessionId, 'live-api', 'codex');

      // Folders should NOT have -claude or -codex suffix
      expect(fs.existsSync(path.join(sessionsDir, 'live-api-coding-nosuf01'))).toBe(true);
      expect(fs.existsSync(path.join(sessionsDir, 'live-api-coding-nosuf02'))).toBe(true);
      expect(fs.existsSync(path.join(sessionsDir, 'live-api-coding-nosuf01-claude'))).toBe(false);
      expect(fs.existsSync(path.join(sessionsDir, 'live-api-coding-nosuf02-codex'))).toBe(false);
    });
  });

  describe('4. .agent0.json Schema Validation', () => {
    it('investigation has coordinators array and activeCoordinatorId', () => {
      const inv = createInvestigationSession('invschema', {
        coordinators: [{ sessionId: 'coord-schema1', status: 'active' }],
        activeCoordinatorId: 'coord-schema1',
      });

      expect(inv).toHaveProperty('coordinators');
      expect(inv).toHaveProperty('activeCoordinatorId');
      expect(Array.isArray(inv.coordinators)).toBe(true);
    });

    it('coordinator has same slackChannel/slackThreadTs as investigation', () => {
      const inv = createInvestigationSession('invsamethread', {
        slackChannel: 'C-SAME-CHANNEL',
        slackThreadTs: '9999999999.999',
      });
      const coord = createCoordinatorSession('coord-samethread', inv.sessionId, {
        slackChannel: 'C-SAME-CHANNEL',
        slackThreadTs: '9999999999.999',
      });

      expect(coord.slackChannel).toBe(inv.slackChannel);
      expect(coord.slackThreadTs).toBe(inv.slackThreadTs);
    });

    it('coding has originalChannel/originalThreadTs pointing to investigation', () => {
      const inv = createInvestigationSession('invoriginal', {
        slackChannel: 'C-ORIGINAL',
        slackThreadTs: '8888888888.888',
      });
      const coord = createCoordinatorSession('coord-original', inv.sessionId);
      const coding = createCodingSession('coding-original', coord.sessionId, 'live-api', 'claude', {
        originalChannel: 'C-ORIGINAL',
        originalThreadTs: '8888888888.888',
      });

      expect(coding.originalChannel).toBe(inv.slackChannel);
      expect(coding.originalThreadTs).toBe(inv.slackThreadTs);
    });

    it('coding has unique slackThreadTs in #agent0-coding', () => {
      createInvestigationSession('invunique1');
      const coord = createCoordinatorSession('coord-unique1', 'invunique1');

      const claude = createCodingSession('coding-uniq001', coord.sessionId, 'live-api', 'claude', {
        slackThreadTs: 'unique-thread-1',
      });
      const codex = createCodingSession('coding-uniq002', coord.sessionId, 'live-api', 'codex', {
        slackThreadTs: 'unique-thread-2',
      });

      expect(claude.slackChannel).toBe('C-AGENT0-CODING');
      expect(codex.slackChannel).toBe('C-AGENT0-CODING');
      expect(claude.slackThreadTs).not.toBe(codex.slackThreadTs);
    });
  });

  describe('5. Session Lookup by Thread (On-Demand Scan)', () => {
    it('findSessionByThread scans investigation-*/.agent0.json for investigation threads', async () => {
      const inv = createInvestigationSession('invlookup1', {
        slackThreadTs: 'inv-thread-lookup',
      });

      const result = await findSessionByThread('inv-thread-lookup');

      expect(result).toBeDefined();
      expect(result?.metadata).toHaveProperty('type', 'investigation');
      expect(result?.metadata).toHaveProperty('sessionId', inv.sessionId);
    });

    it('findSessionByThread scans *-coding-*/.agent0.json for coding threads', async () => {
      createInvestigationSession('invcodlookup');
      const coord = createCoordinatorSession('coord-codlook', 'invcodlookup');
      const coding = createCodingSession('coding-lookup1', coord.sessionId, 'live-api', 'claude', {
        slackThreadTs: 'coding-thread-lookup',
      });

      const result = await findCodingSessionByThread('coding-thread-lookup');

      expect(result).toBeDefined();
      expect(result?.metadata).toHaveProperty('type', 'coding');
      expect((result?.metadata as any).sessionId).toBe(coding.sessionId);
    });

    it('returns correct session for each thread type', async () => {
      const inv = createInvestigationSession('invmulti01', {
        slackThreadTs: 'multi-inv-thread',
      });
      const coord = createCoordinatorSession('coord-multi01', inv.sessionId);
      const coding = createCodingSession('coding-multi01', coord.sessionId, 'live-api', 'claude', {
        slackThreadTs: 'multi-coding-thread',
      });

      const invResult = await findSessionByThread('multi-inv-thread');
      const codingResult = await findCodingSessionByThread('multi-coding-thread');

      expect(invResult?.metadata).toHaveProperty('type', 'investigation');
      expect(codingResult?.metadata).toHaveProperty('type', 'coding');
    });

    it('coordinator NOT separately indexed (shares investigation thread)', async () => {
      const inv = createInvestigationSession('invshared1', {
        slackThreadTs: 'shared-thread-01',
      });
      createCoordinatorSession('coord-shared1', inv.sessionId, {
        slackThreadTs: 'shared-thread-01', // Same thread
      });

      // Looking up the thread should find investigation (higher priority)
      const result = await findSessionByThread('shared-thread-01');
      expect(result?.metadata).toHaveProperty('type', 'investigation');
    });
  });

  describe('6. Follow-up Routing', () => {
    it('follow-up in investigation thread (no active coordinator) routes to investigation', async () => {
      const inv = createInvestigationSession('invroute01', {
        slackThreadTs: 'route-inv-thread',
        coordinators: [],
        activeCoordinatorId: null,
      });

      const result = await findSessionByThread('route-inv-thread');
      expect(result?.metadata).toHaveProperty('type', 'investigation');

      // Should route to investigation since no active coordinator
      const metadata = result?.metadata as InvestigationSessionMetadata;
      expect(metadata.activeCoordinatorId).toBeNull();
    });

    it('follow-up in investigation thread (with active coordinator) should route to coordinator', async () => {
      const inv = createInvestigationSession('invroute02', {
        slackThreadTs: 'route-coord-thread',
        coordinators: [{ sessionId: 'coord-active01', status: 'active' }],
        activeCoordinatorId: 'coord-active01',
      });
      createCoordinatorSession('coord-active01', inv.sessionId, {
        slackThreadTs: 'route-coord-thread',
      });

      const result = await findSessionByThread('route-coord-thread');

      // findSessionByThread returns investigation, but we check activeCoordinatorId
      const metadata = result?.metadata as InvestigationSessionMetadata;
      if (metadata.type === 'investigation' && metadata.activeCoordinatorId) {
        // Route should go to coordinator
        const coordResult = await findSession(metadata.activeCoordinatorId);
        expect(coordResult?.metadata).toHaveProperty('type', 'coordinator');
      }
    });

    it('follow-up in Claude coding thread routes to Claude coding session', async () => {
      createInvestigationSession('invroute03');
      const coord = createCoordinatorSession('coord-route03', 'invroute03');
      createCodingSession('coding-claude03', coord.sessionId, 'live-api', 'claude', {
        slackThreadTs: 'claude-coding-thread',
      });

      const result = await findCodingSessionByThread('claude-coding-thread');
      expect(result?.metadata).toHaveProperty('type', 'coding');
      expect((result?.metadata as any).provider).toBe('claude');
    });

    it('follow-up in Codex coding thread routes to Codex coding session', async () => {
      createInvestigationSession('invroute04');
      const coord = createCoordinatorSession('coord-route04', 'invroute04');
      createCodingSession('coding-codex04', coord.sessionId, 'live-api', 'codex', {
        slackThreadTs: 'codex-coding-thread',
      });

      const result = await findCodingSessionByThread('codex-coding-thread');
      expect(result?.metadata).toHaveProperty('type', 'coding');
      expect((result?.metadata as any).provider).toBe('codex');
    });

    it('NO cross-routing between coding sessions', async () => {
      createInvestigationSession('invnocross');
      const coord = createCoordinatorSession('coord-nocross', 'invnocross');

      createCodingSession('coding-cross01', coord.sessionId, 'live-api', 'claude', {
        slackThreadTs: 'cross-thread-claude',
      });
      createCodingSession('coding-cross02', coord.sessionId, 'live-api', 'codex', {
        slackThreadTs: 'cross-thread-codex',
      });

      const claudeResult = await findCodingSessionByThread('cross-thread-claude');
      const codexResult = await findCodingSessionByThread('cross-thread-codex');

      expect((claudeResult?.metadata as any).provider).toBe('claude');
      expect((codexResult?.metadata as any).provider).toBe('codex');
      expect((claudeResult?.metadata as any).sessionId).not.toBe((codexResult?.metadata as any).sessionId);
    });
  });

  describe('7. Provider Session ID', () => {
    it('Claude: providerSessionId = sessionId', () => {
      createInvestigationSession('invprovider1');
      const coord = createCoordinatorSession('coord-prov01', 'invprovider1');
      const claude = createCodingSession('coding-prov01', coord.sessionId, 'live-api', 'claude');

      expect(claude.providerSessionId).toBe(claude.sessionId);
    });

    it('Codex: providerSessionId captured from CLI output (different from sessionId)', () => {
      createInvestigationSession('invprovider2');
      const coord = createCoordinatorSession('coord-prov02', 'invprovider2');
      const codex = createCodingSession('coding-prov02', coord.sessionId, 'live-api', 'codex');

      // Codex generates its own session ID
      expect(codex.providerSessionId).not.toBe(codex.sessionId);
      expect(codex.providerSessionId).toMatch(/^codex-/);
    });
  });

  describe('8. Multiple Coordinators (Sequential)', () => {
    it("first coordinator completes → status = 'completed', activeCoordinatorId = null", async () => {
      const inv = createInvestigationSession('invmulticoord1', {
        coordinators: [{ sessionId: 'coord-first001', status: 'completed' }],
        activeCoordinatorId: null,
      });
      createCoordinatorSession('coord-first001', inv.sessionId, { status: 'completed' });

      expect(inv.coordinators[0].status).toBe('completed');
      expect(inv.activeCoordinatorId).toBeNull();
    });

    it('second coordinator created → new unique ID, new plans-{shortId} folder', () => {
      const inv = createInvestigationSession('invmulticoord2', {
        coordinators: [
          { sessionId: 'coord-first002', status: 'completed' },
        ],
        activeCoordinatorId: null,
      });

      // Create first coordinator folder (simulating completed coordinator)
      createCoordinatorSession('coord-first002', inv.sessionId, { status: 'completed' });

      // Create second coordinator
      const secondCoord = createCoordinatorSession('coord-second02', inv.sessionId);

      // Different ID
      expect(secondCoord.sessionId).not.toBe('coord-first002');

      // Different folder
      expect(fs.existsSync(path.join(sessionsDir, 'plans-first002'))).toBe(true);
      expect(fs.existsSync(path.join(sessionsDir, 'plans-second02'))).toBe(true);
    });

    it('second coordinator becomes active → activeCoordinatorId updated', () => {
      const inv = createInvestigationSession('invmulticoord3', {
        coordinators: [
          { sessionId: 'coord-first003', status: 'completed' },
          { sessionId: 'coord-second03', status: 'active' },
        ],
        activeCoordinatorId: 'coord-second03',
      });

      expect(inv.activeCoordinatorId).toBe('coord-second03');
    });

    it("investigation's coordinators array has both entries", () => {
      const inv = createInvestigationSession('invmulticoord4', {
        coordinators: [
          { sessionId: 'coord-first004', status: 'completed' },
          { sessionId: 'coord-second04', status: 'active' },
        ],
        activeCoordinatorId: 'coord-second04',
      });

      expect(inv.coordinators).toHaveLength(2);
      expect(inv.coordinators.map(c => c.sessionId)).toContain('coord-first004');
      expect(inv.coordinators.map(c => c.sessionId)).toContain('coord-second04');
    });

    it('follow-up routes to second coordinator (not first)', async () => {
      const inv = createInvestigationSession('invmulticoord5', {
        slackThreadTs: 'multi-coord-thread',
        coordinators: [
          { sessionId: 'coord-first005', status: 'completed' },
          { sessionId: 'coord-second05', status: 'active' },
        ],
        activeCoordinatorId: 'coord-second05',
      });
      createCoordinatorSession('coord-first005', inv.sessionId, {
        slackThreadTs: 'multi-coord-thread',
        status: 'completed',
      });
      createCoordinatorSession('coord-second05', inv.sessionId, {
        slackThreadTs: 'multi-coord-thread',
        status: 'executing',
      });

      const result = await findSessionByThread('multi-coord-thread');

      // Should route to second coordinator (active one), not the investigation
      expect(result).toBeDefined();
      expect(result?.metadata.type).toBe('coordinator');
      const coordMetadata = result?.metadata as CoordinatorSessionMetadata;
      expect(coordMetadata.sessionId).toBe('coord-second05');
      expect(coordMetadata.status).toBe('executing');

      // First coordinator should NOT be returned (it's completed)
      expect(coordMetadata.sessionId).not.toBe('coord-first005');
    });
  });

  describe('9. Coordinator Lifecycle', () => {
    it("create coordinator → added to investigation's coordinators, becomes active", () => {
      const inv = createInvestigationSession('invlifecycle1', {
        coordinators: [{ sessionId: 'coord-lifecycle', status: 'active' }],
        activeCoordinatorId: 'coord-lifecycle',
      });

      expect(inv.coordinators).toHaveLength(1);
      expect(inv.coordinators[0].sessionId).toBe('coord-lifecycle');
      expect(inv.coordinators[0].status).toBe('active');
      expect(inv.activeCoordinatorId).toBe('coord-lifecycle');
    });

    it('coordinator completes → status updated, activeCoordinatorId cleared', () => {
      const inv = createInvestigationSession('invlifecycle2', {
        coordinators: [{ sessionId: 'coord-lifecycle2', status: 'completed' }],
        activeCoordinatorId: null,
      });
      createCoordinatorSession('coord-lifecycle2', inv.sessionId, { status: 'completed' });

      expect(inv.coordinators[0].status).toBe('completed');
      expect(inv.activeCoordinatorId).toBeNull();
    });

    it('new coordinator → new entry, becomes active', () => {
      const inv = createInvestigationSession('invlifecycle3', {
        coordinators: [
          { sessionId: 'coord-old00003', status: 'completed' },
          { sessionId: 'coord-new00003', status: 'active' },
        ],
        activeCoordinatorId: 'coord-new00003',
      });

      expect(inv.coordinators).toHaveLength(2);
      expect(inv.activeCoordinatorId).toBe('coord-new00003');
      expect(inv.coordinators.find(c => c.sessionId === 'coord-new00003')?.status).toBe('active');
    });
  });
});
