import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

// Import after mocking
import { GitSync, createMemoryGitSync } from '../../memory/git-sync';

describe('GitSync', () => {
  let testDir: string;
  let gitSync: GitSync;

  beforeEach(async () => {
    // Create a temp directory with a git repo
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-test-'));

    // Initialize git repo
    await execAsync(`git init "${testDir}"`);
    await execAsync(`git -C "${testDir}" config user.email "test@test.com"`);
    await execAsync(`git -C "${testDir}" config user.name "Test User"`);

    // Create initial commit
    fs.writeFileSync(path.join(testDir, 'README.md'), '# Test Repo\n');
    await execAsync(`git -C "${testDir}" add -A`);
    await execAsync(`git -C "${testDir}" commit -m "Initial commit"`);

    gitSync = new GitSync({
      repoPath: testDir,
      commitPrefix: '[test]',
      authorName: 'Test Bot',
      authorEmail: 'bot@test.com',
    });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  describe('isGitRepo', () => {
    it('returns true for git repository', async () => {
      const result = await gitSync.isGitRepo();
      expect(result).toBe(true);
    });

    it('returns false for non-git directory', async () => {
      const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-'));
      const nonGitSync = new GitSync({ repoPath: nonGitDir });

      const result = await nonGitSync.isGitRepo();
      expect(result).toBe(false);

      fs.rmSync(nonGitDir, { recursive: true, force: true });
    });
  });

  describe('hasChanges', () => {
    it('returns false when no changes', async () => {
      const result = await gitSync.hasChanges();
      expect(result).toBe(false);
    });

    it('returns true when files are modified', async () => {
      fs.writeFileSync(path.join(testDir, 'test.txt'), 'new content');

      const result = await gitSync.hasChanges();
      expect(result).toBe(true);
    });

    it('returns true when files are added', async () => {
      fs.writeFileSync(path.join(testDir, 'new-file.txt'), 'content');

      const result = await gitSync.hasChanges();
      expect(result).toBe(true);
    });

    it('returns true when files are deleted', async () => {
      fs.unlinkSync(path.join(testDir, 'README.md'));

      const result = await gitSync.hasChanges();
      expect(result).toBe(true);
    });
  });

  describe('commitAndPush', () => {
    it('returns no changes when nothing to commit', async () => {
      const result = await gitSync.commitAndPush('Test message');

      expect(result.success).toBe(true);
      expect(result.hasChanges).toBe(false);
      expect(result.message).toBe('No changes to commit');
    });

    it('commits changes with correct prefix', async () => {
      fs.writeFileSync(path.join(testDir, 'test.txt'), 'content');

      const result = await gitSync.commitAndPush('3 memories created');

      // Commit succeeded (push fails without remote, but commit should work)
      expect(result.hasChanges).toBe(true);
      expect(result.commitHash).toBeDefined();

      // Verify commit message
      const { stdout: logOutput } = await execAsync(`git -C "${testDir}" log -1 --pretty=%s`);
      expect(logOutput.trim()).toBe('[test] 3 memories created');
    });

    it('stages all changes including new files', async () => {
      fs.writeFileSync(path.join(testDir, 'new1.txt'), 'content1');
      fs.writeFileSync(path.join(testDir, 'new2.txt'), 'content2');
      fs.mkdirSync(path.join(testDir, 'subdir'));
      fs.writeFileSync(path.join(testDir, 'subdir', 'nested.txt'), 'nested');

      const result = await gitSync.commitAndPush('Multiple files');

      // Commit succeeded (push fails without remote)
      expect(result.hasChanges).toBe(true);

      // Verify all files were committed (status should be clean)
      const { stdout: statusOutput } = await execAsync(`git -C "${testDir}" status --porcelain`);
      expect(statusOutput.trim()).toBe('');
    });

    it('returns error for non-git directory', async () => {
      const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-'));
      const nonGitSync = new GitSync({ repoPath: nonGitDir });

      const result = await nonGitSync.commitAndPush('Test');

      expect(result.success).toBe(false);
      expect(result.error).toContain('not a git repository');

      fs.rmSync(nonGitDir, { recursive: true, force: true });
    });

    it('handles commit message with special characters', async () => {
      fs.writeFileSync(path.join(testDir, 'test.txt'), 'content');

      const result = await gitSync.commitAndPush('Updated "quotes" and $pecial chars');

      // Commit succeeded (push fails without remote)
      expect(result.hasChanges).toBe(true);
      expect(result.commitHash).toBeDefined();
    });

    // Note: Push tests require a remote, which is complex to set up in unit tests
    // The push logic is tested via integration tests or manual testing
    it('attempts push and reports failure without remote', async () => {
      fs.writeFileSync(path.join(testDir, 'test.txt'), 'content');

      const result = await gitSync.commitAndPush('Test');

      // Commit succeeds but push fails (no remote)
      expect(result.hasChanges).toBe(true);
      expect(result.commitHash).toBeDefined();
      // Push will fail because there's no remote
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe('pull', () => {
    it('returns error for non-git directory', async () => {
      const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-'));
      const nonGitSync = new GitSync({ repoPath: nonGitDir });

      const result = await nonGitSync.pull();

      expect(result.success).toBe(false);
      expect(result.error).toContain('not a git repository');

      fs.rmSync(nonGitDir, { recursive: true, force: true });
    });

    it('reports failure when no remote configured', async () => {
      const result = await gitSync.pull();

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe('getCurrentCommit', () => {
    it('returns current commit hash', async () => {
      const hash = await gitSync.getCurrentCommit();

      expect(hash).toBeDefined();
      expect(hash).toMatch(/^[a-f0-9]{40}$/);
    });

    it('returns undefined for non-git directory', async () => {
      const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-'));
      const nonGitSync = new GitSync({ repoPath: nonGitDir });

      const hash = await nonGitSync.getCurrentCommit();

      expect(hash).toBeUndefined();

      fs.rmSync(nonGitDir, { recursive: true, force: true });
    });
  });

  describe('getRemoteUrl', () => {
    it('returns undefined when no remote configured', async () => {
      const url = await gitSync.getRemoteUrl();
      expect(url).toBeUndefined();
    });

    it('returns remote URL when configured', async () => {
      await execAsync(`git -C "${testDir}" remote add origin https://github.com/test/repo.git`);

      const url = await gitSync.getRemoteUrl();
      expect(url).toBe('https://github.com/test/repo.git');
    });
  });
});

describe('createMemoryGitSync', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('creates GitSync instance by default', () => {
    const sync = createMemoryGitSync('/memory');

    expect(sync).toBeDefined();
    expect(sync).toBeInstanceOf(GitSync);
  });

  it('returns undefined when MEMORY_GIT_ENABLED=false', () => {
    process.env.MEMORY_GIT_ENABLED = 'false';

    const sync = createMemoryGitSync('/memory');

    expect(sync).toBeUndefined();
  });

  it('uses custom author from env vars', () => {
    process.env.GIT_AUTHOR_NAME = 'Custom Bot';
    process.env.GIT_AUTHOR_EMAIL = 'custom@example.com';

    const sync = createMemoryGitSync('/memory');

    expect(sync).toBeDefined();
    // Note: We can't easily verify the author without making commits
    // This is verified via integration testing
  });
});
