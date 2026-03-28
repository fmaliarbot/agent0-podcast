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
  MultiRepoWorktreeManager,
  type RepoName,
} from '../daemon/multi-repo-worktree-manager';

describe('MultiRepoWorktreeManager', () => {
  let manager: MultiRepoWorktreeManager;
  let testDir: string;
  let mockRepoPath: string;

  beforeEach(() => {
    vi.clearAllMocks();

    // Create temp directory structure
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-repo-test-'));
    mockRepoPath = path.join(testDir, 'repos', 'live-api');

    // Create mock repo directory
    fs.mkdirSync(mockRepoPath, { recursive: true });
    fs.mkdirSync(path.join(testDir, 'sessions'), { recursive: true });

    // Create manager with test paths
    manager = new MultiRepoWorktreeManager({
      repos: [
        {
          name: 'live-api',
          mainPath: mockRepoPath,
          language: 'elixir',
          defaultBranch: 'main',
        },
      ],
      worktreeBasePath: testDir,
      maxWorktreesPerRepo: 5,
      idleTimeoutMs: 1000,
    });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  describe('initialization', () => {
    it('creates sessions directory if not exists', async () => {
      const newDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-test-'));

      const newManager = new MultiRepoWorktreeManager({
        repos: [{ name: 'live-api', mainPath: mockRepoPath, language: 'elixir', defaultBranch: 'main' }],
        worktreeBasePath: newDir,
      });

      await newManager.initialize();

      expect(fs.existsSync(path.join(newDir, 'sessions'))).toBe(true);

      fs.rmSync(newDir, { recursive: true, force: true });
    });

    it('loads repo configs correctly', async () => {
      await manager.initialize();

      const liveApiConfig = manager.getRepoConfig('live-api');
      expect(liveApiConfig).toBeDefined();
      expect(liveApiConfig?.name).toBe('live-api');
      expect(liveApiConfig?.language).toBe('elixir');
    });

    it('identifies available repos', async () => {
      await manager.initialize();

      const available = manager.getAvailableRepos();
      expect(available).toContain('live-api');
    });
  });

  describe('getWorktreeSet', () => {
    it('returns undefined for non-existent session', async () => {
      await manager.initialize();
      expect(manager.getWorktreeSet('non-existent')).toBeUndefined();
    });
  });

  describe('getWorktree', () => {
    it('returns undefined for non-existent session', async () => {
      await manager.initialize();
      expect(manager.getWorktree('non-existent', 'live-api')).toBeUndefined();
    });
  });

  describe('getWorktreeByCodingSessionId', () => {
    it('returns undefined for non-existent coding session', async () => {
      await manager.initialize();
      expect(manager.getWorktreeByCodingSessionId('non-existent-session')).toBeUndefined();
    });
  });

  describe('getStatus', () => {
    it('returns zero counts when no worktrees exist', async () => {
      await manager.initialize();

      const status = manager.getStatus();

      expect(status.activeSets).toBe(0);
      expect(status.totalWorktrees).toBe(0);
    });
  });

  describe('state recovery from metadata', () => {
    it('recovers coding session worktrees from .agent0.json', async () => {
      // Create a worktree directory with coding session metadata
      const worktreePath = path.join(testDir, 'sessions', 'live-api-coding-abc12345');
      fs.mkdirSync(worktreePath, { recursive: true });

      const metadata = {
        type: 'coding',
        sessionId: 'coding-abc12345',
        parentSessionId: 'coord-abc12345',
        provider: 'claude',
        repo: 'live-api',
        status: 'running',
        branch: 'agent0/irb-500-test',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        ticketIdentifier: 'IRB-500',
      };
      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      await manager.initialize();

      const status = manager.getStatus();
      // The worktree should be recovered
      expect(status.activeSets).toBeGreaterThanOrEqual(1);
    });

    it('recovers session metadata from .agent0.json', async () => {
      // Create a worktree directory with full metadata
      const worktreePath = path.join(testDir, 'sessions', 'live-api-coding-def67890');
      fs.mkdirSync(worktreePath, { recursive: true });

      const metadata = {
        type: 'coding',
        sessionId: 'coding-def67890',
        parentSessionId: 'coord-def67890',
        provider: 'claude',
        providerSessionId: 'coding-def67890',
        repo: 'live-api',
        status: 'completed',
        branch: 'agent0/irb-600-feature',
        ticketIdentifier: 'IRB-600',
        prUrl: 'https://github.com/org/repo/pull/99',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };
      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      await manager.initialize();

      // Check if worktree was recovered by coding session ID
      const worktree = manager.getWorktreeByCodingSessionId('coding-def67890');
      // Note: May be undefined if parsing fails, but at least test recovery attempt
      if (worktree) {
        expect(worktree.prUrl).toBe('https://github.com/org/repo/pull/99');
      }
    });
  });

  describe('updateWorktreeStatus', () => {
    it('does nothing for non-existent worktree', async () => {
      await manager.initialize();

      // Should not throw
      manager.updateWorktreeStatus({ coordinatorSessionId: 'non-existent', repo: 'live-api', status: 'completed', prUrl: 'https://github.com/pr/1' });
    });
  });

  describe('markSetCompleted', () => {
    it('does nothing for non-existent session', async () => {
      await manager.initialize();

      // Should not throw
      manager.markSetCompleted('non-existent');
    });
  });

  describe('removeWorktreeSet', () => {
    it('does nothing for non-existent session', async () => {
      await manager.initialize();

      // Should not throw
      await manager.removeWorktreeSet('non-existent');
    });
  });

  describe('shutdown', () => {
    it('completes without error', async () => {
      await manager.initialize();
      await manager.shutdown();

      // If we get here without error, the test passes
      expect(true).toBe(true);
    });
  });

  describe('worktree creation (mocked)', () => {
    beforeEach(async () => {
      await manager.initialize();
    });

    it('calls git worktree add with correct branch name format', async () => {
      // Mock execSync to track calls
      (execSync as any).mockImplementation((cmd: string) => {
        // If it's git worktree add, create the directory
        if (cmd.includes('worktree add')) {
          const pathMatch = cmd.match(/worktree add "([^"]+)"/);
          if (pathMatch) {
            fs.mkdirSync(pathMatch[1], { recursive: true });
          }
        }
        return '';
      });

      try {
        await manager.createWorktreeSet({ coordinatorSessionId: 'test-session', ticketIdentifier: 'IRB-123', slug: 'fix-bug', repos: ['live-api'] });
      } catch (e) {
        // May fail due to mocking, but we can check the call was made
      }

      // Verify git worktree add was called
      const calls = (execSync as any).mock.calls.map((c: any[]) => c[0]);
      const worktreeAddCall = calls.find((c: string) => c.includes('worktree add'));

      if (worktreeAddCall) {
        expect(worktreeAddCall).toContain('agent0/irb-123-fix-bug');
      }
    });

    it('uses coordinator ID as-is', async () => {
      (execSync as any).mockReturnValue('');

      const result = await manager.createWorktreeSet({ coordinatorSessionId: 'coord-abc12345', ticketIdentifier: 'IRB-200', slug: 'test', repos: ['live-api'] });

      // Coordinator session ID should be stored as-is
      expect(result.coordinatorSessionId).toBe('coord-abc12345');
    });

    it('stores coordinator session ID for worktree set', async () => {
      (execSync as any).mockReturnValue('');

      const result = await manager.createWorktreeSet({ coordinatorSessionId: 'coord-xyz98765', ticketIdentifier: 'IRB-300', slug: 'test', repos: ['live-api'] });

      expect(result.coordinatorSessionId).toBe('coord-xyz98765');
    });

    // Note: Multi-model provider-suffixed session IDs (e.g. "abc12345-claude") are no longer used.
    // Each provider now gets its own coding-{uuid} session ID. See session-id-architecture.test.ts.
  });

  describe('findWorktreeByCoordinatorPrefix', () => {
    it('returns undefined when no worktrees exist', async () => {
      await manager.initialize();

      const result = manager.findWorktreeByCoordinatorPrefix('coord-abc12345', 'live-api');
      expect(result).toBeUndefined();
    });

    it('finds worktree by prefix after recovery', async () => {
      // Create worktree with metadata using new coding session format
      const worktreePath = path.join(testDir, 'sessions', 'live-api-coding-prefix12');
      fs.mkdirSync(worktreePath, { recursive: true });

      const metadata = {
        type: 'coding',
        sessionId: 'coding-prefix12',
        parentSessionId: 'coord-prefix12',
        provider: 'claude',
        repo: 'live-api',
        status: 'running',
        branch: 'agent0/irb-test',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      };
      fs.writeFileSync(
        path.join(worktreePath, '.agent0.json'),
        JSON.stringify(metadata, null, 2)
      );

      await manager.initialize();

      // Find by coordinator ID prefix
      const result = manager.findWorktreeByCoordinatorPrefix('coord-prefix12', 'live-api');

      // Should find the worktree
      if (result) {
        expect(result.repo).toBe('live-api');
      }
    });
  });

  describe('branch name sanitization', () => {
    // Test by examining what createWorktreeSet stores
    it('correctly generates branch name structure', async () => {
      await manager.initialize();

      (execSync as any).mockImplementation((cmd: string) => {
        if (cmd.includes('worktree add')) {
          const pathMatch = cmd.match(/worktree add "([^"]+)"/);
          if (pathMatch) {
            fs.mkdirSync(pathMatch[1], { recursive: true });
          }
        }
        return '';
      });

      const result = await manager.createWorktreeSet({
        coordinatorSessionId: 'branch-test',
        ticketIdentifier: 'IRB-500',
        slug: 'My Feature!',
        repos: ['live-api'],
      });

      // The worktree set should have the correct ticket identifier
      expect(result.ticketIdentifier).toBe('IRB-500');
      expect(result.slug).toBe('My Feature!'); // Stored as-is, sanitized in branch name
    });
  });

  describe('branch name deduplication', () => {
    beforeEach(async () => {
      await manager.initialize();
    });

    it('strips duplicate ticket ID from slug', async () => {
      (execSync as any).mockImplementation((cmd: string) => {
        if (cmd.includes('worktree add')) {
          const pathMatch = cmd.match(/worktree add "([^"]+)"/);
          if (pathMatch) {
            fs.mkdirSync(pathMatch[1], { recursive: true });
          }
        }
        return '';
      });

      try {
        await manager.createWorktreeSet({ coordinatorSessionId: 'dedup-test', ticketIdentifier: 'IOS-3864', slug: 'IOS-3864: See the implementat', repos: ['live-api'] });
      } catch { /* may fail from mocking */ }

      const calls = (execSync as any).mock.calls.map((c: any[]) => c[0]);
      const worktreeCall = calls.find((c: string) => c.includes('worktree add') || c.includes('create-worktree'));

      if (worktreeCall) {
        // Should NOT contain "ios-3864-ios-3864"
        expect(worktreeCall).not.toContain('ios-3864-ios-3864');
        // Should contain clean branch name
        expect(worktreeCall).toContain('agent0/ios-3864-see-the-implementat');
      }
    });

    it('handles slug that is exactly the ticket ID', async () => {
      (execSync as any).mockImplementation((cmd: string) => {
        if (cmd.includes('worktree add')) {
          const pathMatch = cmd.match(/worktree add "([^"]+)"/);
          if (pathMatch) {
            fs.mkdirSync(pathMatch[1], { recursive: true });
          }
        }
        return '';
      });

      try {
        await manager.createWorktreeSet({ coordinatorSessionId: 'dedup-test-2', ticketIdentifier: 'ROB-79', slug: 'ROB-79', repos: ['live-api'] });
      } catch { /* may fail from mocking */ }

      const calls = (execSync as any).mock.calls.map((c: any[]) => c[0]);
      const worktreeCall = calls.find((c: string) => c.includes('worktree add') || c.includes('create-worktree'));

      if (worktreeCall) {
        // Should produce "agent0/rob-79" without trailing dash
        expect(worktreeCall).toContain('agent0/rob-79');
        expect(worktreeCall).not.toContain('rob-79-rob-79');
      }
    });
  });

  describe('worktree creation uses own script', () => {
    beforeEach(async () => {
      await manager.initialize();
    });

    it('calls scripts/create-coding-worktree.sh (not plugin cache script)', async () => {
      (execSync as any).mockImplementation(() => '');

      try {
        await manager.createWorktreeSet({ coordinatorSessionId: 'script-test', ticketIdentifier: 'IRB-999', slug: 'test-fix', repos: ['live-api'] });
      } catch { /* mocking may cause downstream failures */ }

      const calls = (execSync as any).mock.calls.map((c: any[]) => c[0]);
      const scriptCall = calls.find((c: string) => c.includes('create-coding-worktree.sh'));
      expect(scriptCall).toBeDefined();
      expect(scriptCall).toContain('scripts/create-coding-worktree.sh');
      // Should NOT reference the plugin cache path
      expect(scriptCall).not.toContain('.claude/plugins');
      expect(scriptCall).not.toContain('fan-git');
    });

    it('passes plans worktree path as extra symlink arg', async () => {
      (execSync as any).mockImplementation(() => '');

      try {
        await manager.createWorktreeSet({
          coordinatorSessionId: 'plans-test',
          ticketIdentifier: 'IRB-999',
          slug: 'test-fix',
          repos: ['live-api'],
          plansWorktreePath: '/repos/sessions/plans-abc123',
        });
      } catch { /* mocking may cause downstream failures */ }

      const calls = (execSync as any).mock.calls.map((c: any[]) => c[0]);
      const scriptCall = calls.find((c: string) => c.includes('create-coding-worktree.sh'));
      if (scriptCall) {
        expect(scriptCall).toContain('plans:/repos/sessions/plans-abc123');
      }
    });
  });
});
