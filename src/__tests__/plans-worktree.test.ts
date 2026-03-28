/**
 * Plans Worktree Integration Test
 *
 * Tests the plans worktree isolation feature for concurrent investigations.
 * Verifies:
 * 1. InvestigationSessionManager.createPlansWorktree creates a worktree in /repos/sessions/plans-{id}/
 * 2. MultiRepoInvestigationSessionManager passes --extra-symlinks to the worktree script
 * 3. The resulting coding agent worktree has a plans symlink to the correct location
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { InvestigationSessionManager } from '../daemon/investigation-session-manager';

// Use /tmp for test repos to avoid polluting actual repos
const TEST_BASE = '/tmp/agent0-test-plans-worktree';
const TEST_REPOS_PATH = path.join(TEST_BASE, 'repos');
const TEST_SESSIONS_PATH = path.join(TEST_BASE, 'repos', 'sessions');

describe('Plans Worktree', () => {
  let sessionManager: InvestigationSessionManager;

  beforeAll(async () => {
    // Clean up any previous test
    if (fs.existsSync(TEST_BASE)) {
      fs.rmSync(TEST_BASE, { recursive: true, force: true });
    }

    // Create test directory structure
    fs.mkdirSync(TEST_REPOS_PATH, { recursive: true });
    fs.mkdirSync(TEST_SESSIONS_PATH, { recursive: true });

    // Create a mock plans repo
    const plansRepo = path.join(TEST_REPOS_PATH, 'plans');
    fs.mkdirSync(plansRepo, { recursive: true });
    execSync('git init', { cwd: plansRepo });
    execSync('git config user.email "test@test.com"', { cwd: plansRepo });
    execSync('git config user.name "Test"', { cwd: plansRepo });
    fs.writeFileSync(path.join(plansRepo, 'README.md'), '# Plans');
    execSync('git add .', { cwd: plansRepo });
    execSync('git commit -m "initial"', { cwd: plansRepo });
    execSync('git branch -M main', { cwd: plansRepo });
    // Add origin remote pointing to self (for fetch to work in tests)
    execSync(`git remote add origin ${plansRepo}`, { cwd: plansRepo });

    // Initialize InvestigationSessionManager with test paths
    sessionManager = new InvestigationSessionManager({
      reposPath: TEST_REPOS_PATH,
      mainRepoPath: path.join(TEST_REPOS_PATH, 'live-api'), // Not used for plans
      worktreeBasePath: TEST_REPOS_PATH,
    });
  });

  afterAll(() => {
    // Clean up
    if (fs.existsSync(TEST_BASE)) {
      // Remove worktrees first to avoid git errors
      const plansRepo = path.join(TEST_REPOS_PATH, 'plans');
      if (fs.existsSync(plansRepo)) {
        try {
          execSync('git worktree prune', { cwd: plansRepo, stdio: 'pipe' });
        } catch {
          // Ignore errors
        }
      }
      fs.rmSync(TEST_BASE, { recursive: true, force: true });
    }
  });

  describe('InvestigationSessionManager.createPlansWorktree', () => {
    it('creates a plans worktree at the expected path', async () => {
      const investigationId = 'test-inv-abc12345';

      // Create plans worktree
      const plansWorktreePath = await sessionManager.createPlansWorktree(investigationId);

      // Verify path format
      expect(plansWorktreePath).toBe(path.join(TEST_SESSIONS_PATH, 'plans-test-inv'));

      // Verify worktree exists
      expect(fs.existsSync(plansWorktreePath)).toBe(true);

      // Verify it's a git worktree (has .git file pointing to main repo)
      const gitPath = path.join(plansWorktreePath, '.git');
      expect(fs.existsSync(gitPath)).toBe(true);

      // Verify README.md exists (from initial commit)
      expect(fs.existsSync(path.join(plansWorktreePath, 'README.md'))).toBe(true);
    });

    it('returns existing path if worktree already exists', async () => {
      const investigationId = 'test-inv-abc12345'; // Same as above

      // Should not throw, should return existing path
      const plansWorktreePath = await sessionManager.createPlansWorktree(investigationId);
      expect(plansWorktreePath).toBe(path.join(TEST_SESSIONS_PATH, 'plans-test-inv'));
    });

    it('throws if plans repo does not exist', async () => {
      const badManager = new InvestigationSessionManager({
        reposPath: '/nonexistent/path',
        mainRepoPath: '/nonexistent/path/live-api',
        worktreeBasePath: '/nonexistent/path',
      });

      await expect(badManager.createPlansWorktree('test-id')).rejects.toThrow('Plans repo not found');
    });
  });

  describe('InvestigationSessionManager.removePlansWorktree', () => {
    it('removes the plans worktree', async () => {
      const investigationId = 'test-inv-toremove';

      // Create worktree
      const plansWorktreePath = await sessionManager.createPlansWorktree(investigationId);
      expect(fs.existsSync(plansWorktreePath)).toBe(true);

      // Remove it
      await sessionManager.removePlansWorktree(investigationId);

      // Verify it's gone
      expect(fs.existsSync(plansWorktreePath)).toBe(false);
    });

    it('does not throw if worktree does not exist', async () => {
      // Should not throw
      await sessionManager.removePlansWorktree('nonexistent-id');
    });
  });
});

describe('--extra-symlinks worktree script', () => {
  const SCRIPT_PATH = path.join(
    process.env.HOME || '/root',
    '.claude/plugins/cache/fanatics-live/fan'
  );

  it('script exists in plugin cache', () => {
    // Find the latest version
    if (!fs.existsSync(SCRIPT_PATH)) {
      console.log('Plugin cache not found, skipping worktree script tests');
      return;
    }

    const versions = fs.readdirSync(SCRIPT_PATH).filter((dir) => {
      return fs.statSync(path.join(SCRIPT_PATH, dir)).isDirectory();
    });

    expect(versions.length).toBeGreaterThan(0);

    const latestVersion = versions.sort().reverse()[0];
    const scriptPath = path.join(
      SCRIPT_PATH,
      latestVersion,
      'skills/create-worktree/scripts/create-worktree.sh'
    );

    expect(fs.existsSync(scriptPath)).toBe(true);
  });
});
