import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DirectivesManager } from '../../memory-service/directives';
import { Topics } from '../../nats';

function createMockNats(initialContent = '') {
  const files: Record<string, string> = { 'directives.md': initialContent };
  return {
    request: vi.fn(async (topic: string, data: any) => {
      if (topic === Topics.contextFileRead()) {
        return { success: true, content: files[data.file] || '' };
      }
      if (topic === Topics.contextFileWrite()) {
        files[data.file] = data.content;
        return { success: true, bytesWritten: data.content.length };
      }
      return { success: false, error: 'unknown topic' };
    }),
    getStored: (file = 'directives.md') => files[file] || '',
  };
}

describe('DirectivesManager', () => {
  let tmpDir: string;
  let mockNats: ReturnType<typeof createMockNats>;
  let manager: DirectivesManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'directives-test-'));
    mockNats = createMockNats();
    manager = new DirectivesManager(mockNats as any, {
      persistPath: path.join(tmpDir, 'persist', 'directives.md'),
      memoryRepoPath: tmpDir,
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('read', () => {
    it('scaffolds file with all sections when daemon returns empty', async () => {
      const content = await manager.read();
      expect(content).toContain('# Global Preferences & Directives');
      expect(content).toContain('## Architecture');
      expect(content).toContain('## People & Contacts');
      expect(content).toContain('## Workflow');
      expect(content).toContain('## General');
    });

    it('writes scaffold to daemon on first read', async () => {
      await manager.read();
      expect(mockNats.request).toHaveBeenCalledWith(
        Topics.contextFileWrite(),
        expect.objectContaining({ file: 'directives.md' }),
        expect.any(Object)
      );
    });

    it('returns existing content from daemon', async () => {
      mockNats = createMockNats('# Existing\n- old rule');
      manager = new DirectivesManager(mockNats as any, {
        persistPath: path.join(tmpDir, 'persist', 'directives.md'),
        memoryRepoPath: tmpDir,
      });

      const content = await manager.read();
      expect(content).toBe('# Existing\n- old rule');
    });
  });

  describe('append', () => {
    it('appends a directive under the correct section', async () => {
      await manager.append('team-marketplace uses Go, not Elixir', 'Architecture', '@michael');
      const content = await manager.read();
      expect(content).toContain('- team-marketplace uses Go, not Elixir — @michael,');
    });

    it('appends to General when no section specified', async () => {
      await manager.append('test directive');
      const content = await manager.read();
      const generalIdx = content.indexOf('## General');
      const entryIdx = content.indexOf('- test directive');
      expect(entryIdx).toBeGreaterThan(generalIdx);
    });

    it('includes date in attribution', async () => {
      await manager.append('some rule', 'Workflow', '@alice');
      const content = await manager.read();
      const today = new Date().toISOString().split('T')[0];
      expect(content).toContain(today);
    });

    it('adds multiple entries under the same section', async () => {
      await manager.append('rule one', 'Workflow');
      await manager.append('rule two', 'Workflow');
      const content = await manager.read();
      expect(content).toContain('- rule one');
      expect(content).toContain('- rule two');
    });

    it('keeps entries in the correct section', async () => {
      await manager.append('arch thing', 'Architecture');
      await manager.append('workflow thing', 'Workflow');
      const content = await manager.read();

      const archIdx = content.indexOf('## Architecture');
      const workflowIdx = content.indexOf('## Workflow');
      const archEntryIdx = content.indexOf('- arch thing');
      const workflowEntryIdx = content.indexOf('- workflow thing');

      expect(archEntryIdx).toBeGreaterThan(archIdx);
      expect(archEntryIdx).toBeLessThan(workflowIdx);
      expect(workflowEntryIdx).toBeGreaterThan(workflowIdx);
    });
  });

  describe('remove', () => {
    it('removes a matching directive', async () => {
      await manager.append('team-marketplace uses Go', 'Architecture');
      const removed = await manager.remove('team-marketplace uses Go');
      expect(removed).toBeTruthy();
      expect(removed).toContain('team-marketplace uses Go');

      const content = await manager.read();
      expect(content).not.toContain('team-marketplace uses Go');
    });

    it('returns null when no match found', async () => {
      await manager.append('some directive', 'General');
      const removed = await manager.remove('nonexistent directive');
      expect(removed).toBeNull();
    });

    it('only removes the first match', async () => {
      await manager.append('always check Datadog', 'Workflow');
      await manager.append('always check Redis', 'Workflow');
      await manager.remove('always check Datadog');
      const content = await manager.read();
      expect(content).not.toContain('always check Datadog');
      expect(content).toContain('always check Redis');
    });

    it('matches case-insensitively', async () => {
      await manager.append('Team uses TypeScript', 'Architecture');
      const removed = await manager.remove('team uses typescript');
      expect(removed).toBeTruthy();
    });
  });

  describe('handleRequest', () => {
    it('handles read action', async () => {
      const result = await manager.handleRequest({ action: 'read' });
      expect(result.success).toBe(true);
      expect(result.content).toContain('# Global Preferences & Directives');
    });

    it('handles append action', async () => {
      const result = await manager.handleRequest({
        action: 'append',
        entry: 'new rule',
        section: 'Workflow',
        user: '@bob',
      });
      expect(result.success).toBe(true);
      expect(result.content).toContain('new rule');
    });

    it('handles remove action', async () => {
      await manager.append('removable rule', 'General');
      const result = await manager.handleRequest({
        action: 'remove',
        entry: 'removable rule',
      });
      expect(result.success).toBe(true);
    });

    it('returns error for append without entry', async () => {
      const result = await manager.handleRequest({ action: 'append' });
      expect(result.success).toBe(false);
      expect(result.error).toContain('Missing entry');
    });

    it('returns error for remove with no match', async () => {
      const result = await manager.handleRequest({ action: 'remove', entry: 'nothing' });
      expect(result.success).toBe(false);
      expect(result.error).toContain('No matching');
    });
  });

  describe('bootstrap', () => {
    it('scaffolds when daemon and persist are both empty', async () => {
      const result = await manager.bootstrap();
      expect(result).toBe(true);
      const stored = mockNats.getStored();
      expect(stored).toContain('# Global Preferences & Directives');
    });

    it('pushes persisted content to daemon when daemon is empty', async () => {
      const persistDir = path.join(tmpDir, 'persist');
      fs.mkdirSync(persistDir, { recursive: true });
      fs.writeFileSync(path.join(persistDir, 'directives.md'), '# Persisted content\n- old rule');

      const result = await manager.bootstrap();
      expect(result).toBe(true);

      const stored = mockNats.getStored();
      expect(stored).toContain('old rule');
    });

    it('does not overwrite daemon content when it already exists', async () => {
      mockNats = createMockNats('# Existing daemon content\n- existing rule');
      manager = new DirectivesManager(mockNats as any, {
        persistPath: path.join(tmpDir, 'persist', 'directives.md'),
        memoryRepoPath: tmpDir,
      });

      const result = await manager.bootstrap();
      expect(result).toBe(true);
      expect(mockNats.getStored()).toContain('existing rule');
    });

    it('merges daemon and git content when both exist', async () => {
      const daemonContent = '# Global Preferences & Directives\n\n## General\n- daemon only rule — mike, 2026-03-21\n- shared rule — mike, 2026-03-21\n\n## Architecture\n\n## People & Contacts\n\n## Workflow\n\n';
      const gitContent = '# Global Preferences & Directives\n\n## General\n- git only rule — prod, 2026-03-20\n- shared rule — prod, 2026-03-20\n\n## Architecture\n\n## People & Contacts\n\n## Workflow\n\n';

      mockNats = createMockNats(daemonContent);
      manager = new DirectivesManager(mockNats as any, {
        persistPath: path.join(tmpDir, 'persist', 'directives.md'),
        memoryRepoPath: tmpDir,
      });

      const persistDir = path.join(tmpDir, 'persist');
      fs.mkdirSync(persistDir, { recursive: true });
      fs.writeFileSync(path.join(persistDir, 'directives.md'), gitContent);

      const result = await manager.bootstrap();
      expect(result).toBe(true);

      const stored = mockNats.getStored();
      expect(stored).toContain('daemon only rule');
      expect(stored).toContain('git only rule');
      expect(stored).toContain('shared rule');
      // shared rule should appear only once (deduped by content)
      const matches = stored.match(/shared rule/g);
      expect(matches).toHaveLength(1);
    });
  });

  describe('getApproxTokenCount', () => {
    it('returns approximate token count', async () => {
      await manager.append('a directive that is moderately long in length', 'General');
      const count = await manager.getApproxTokenCount();
      expect(count).toBeGreaterThan(0);
    });
  });

  describe('per-user preferences', () => {
    it('returns empty string when no user prefs exist', async () => {
      const prefs = await manager.readUserPrefs('U12345ABCD');
      expect(prefs).toBe('');
    });

    it('appends a user preference with scaffolded header', async () => {
      const line = await manager.appendUserPref('U12345ABCD', 'I prefer verbose output', 'Mike');
      expect(line).toContain('I prefer verbose output');
      expect(line).toContain(new Date().toISOString().split('T')[0]);

      const prefs = await manager.readUserPrefs('U12345ABCD');
      expect(prefs).toContain('# Preferences for Mike (U12345ABCD)');
      expect(prefs).toContain('- I prefer verbose output');
    });

    it('appends multiple user preferences', async () => {
      await manager.appendUserPref('U12345ABCD', 'pref one');
      await manager.appendUserPref('U12345ABCD', 'pref two');
      const prefs = await manager.readUserPrefs('U12345ABCD');
      expect(prefs).toContain('- pref one');
      expect(prefs).toContain('- pref two');
    });

    it('keeps user prefs separate per user', async () => {
      await manager.appendUserPref('UAAA111111', 'user A pref');
      await manager.appendUserPref('UBBB222222', 'user B pref');

      const prefsA = await manager.readUserPrefs('UAAA111111');
      const prefsB = await manager.readUserPrefs('UBBB222222');
      expect(prefsA).toContain('user A pref');
      expect(prefsA).not.toContain('user B pref');
      expect(prefsB).toContain('user B pref');
      expect(prefsB).not.toContain('user A pref');
    });

    it('removes a user preference', async () => {
      await manager.appendUserPref('U12345ABCD', 'remove me');
      await manager.appendUserPref('U12345ABCD', 'keep me');
      const removed = await manager.removeUserPref('U12345ABCD', 'remove me');
      expect(removed).toContain('remove me');

      const prefs = await manager.readUserPrefs('U12345ABCD');
      expect(prefs).not.toContain('remove me');
      expect(prefs).toContain('keep me');
    });

    it('returns null when removing non-existent pref', async () => {
      const removed = await manager.removeUserPref('U12345ABCD', 'nothing');
      expect(removed).toBeNull();
    });

    it('user prefs do not affect global directives', async () => {
      await manager.appendUserPref('U12345ABCD', 'my personal pref');
      await manager.append('team rule', 'General');
      const teamContent = await manager.read();
      expect(teamContent).toContain('team rule');
      expect(teamContent).not.toContain('my personal pref');
    });
  });

  describe('handleRequest with target=user', () => {
    it('reads user prefs', async () => {
      await manager.appendUserPref('U12345ABCD', 'my pref');
      const result = await manager.handleRequest({
        action: 'read',
        target: 'user',
        slackUserId: 'U12345ABCD',
      });
      expect(result.success).toBe(true);
      expect(result.content).toContain('my pref');
    });

    it('appends user pref via handleRequest', async () => {
      const result = await manager.handleRequest({
        action: 'append',
        entry: 'new user pref',
        target: 'user',
        slackUserId: 'U12345ABCD',
        user: 'Mike',
      });
      expect(result.success).toBe(true);
      expect(result.content).toContain('new user pref');
    });

    it('removes user pref via handleRequest', async () => {
      await manager.appendUserPref('U12345ABCD', 'remove this');
      const result = await manager.handleRequest({
        action: 'remove',
        entry: 'remove this',
        target: 'user',
        slackUserId: 'U12345ABCD',
      });
      expect(result.success).toBe(true);
    });

    it('returns error when slackUserId missing for user target', async () => {
      const result = await manager.handleRequest({
        action: 'read',
        target: 'user',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('slackUserId');
    });
  });
});
