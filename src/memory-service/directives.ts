/**
 * Directives Manager
 *
 * Manages directives.md (global) and user-prefs/{slackId}.md (per-user) files.
 * The authoritative copies live on the daemon pod at /root/.claude/.
 * This manager reads/writes them via NATS (context.read / context.write) and keeps
 * backup copies in the memory git repo for pod-restart persistence.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync, execFileSync } from 'child_process';
import { NATSClient, Topics } from '../nats';

const GIT_AUTHOR = '-c user.name="agent0-memory-service" -c user.email="agent0@fanatics.com"';
import type {
  MemoryDirectiveSection,
  MemorySyncDirectivesRequest,
  MemorySyncDirectivesResponse,
  ContextFileReadRequest,
  ContextFileReadResponse,
  ContextFileWriteRequest,
  ContextFileWriteResponse,
  ContextFileName,
} from '../nats/types';

const SECTIONS: MemoryDirectiveSection[] = ['Architecture', 'People & Contacts', 'Workflow', 'General'];

/**
 * Extract directive lines (starting with "- ") from each section in a directives file.
 * Returns a map of section name → Set of directive lines.
 */
function parseDirectiveLines(content: string): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  let currentSection = '';

  for (const line of content.split('\n')) {
    const sectionMatch = line.match(/^## (.+)$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1];
      if (!result.has(currentSection)) result.set(currentSection, new Set());
    } else if (line.startsWith('- ') && currentSection) {
      result.get(currentSection)!.add(line);
    }
  }
  return result;
}

/**
 * Normalize a directive line for deduplication: lowercase, strip trailing attribution.
 * "- foo bar — mike, 2026-03-21" → "foo bar"
 */
function directiveKey(line: string): string {
  return line.replace(/^- /, '').replace(/\s*—\s*.*$/, '').toLowerCase().trim();
}

/**
 * Merge two directive files. Takes the union of directive lines per section.
 * When two lines have the same content (ignoring attribution), keeps the one from `primary`.
 */
function mergeDirectives(primary: string, secondary: string): string {
  const primaryLines = parseDirectiveLines(primary);
  const secondaryLines = parseDirectiveLines(secondary);

  const allSections = new Set([...primaryLines.keys(), ...secondaryLines.keys()]);

  let merged = FILE_HEADER;
  for (const section of SECTIONS) {
    merged += `## ${section}\n`;
    const pLines = primaryLines.get(section) || new Set<string>();
    const sLines = secondaryLines.get(section) || new Set<string>();

    const seen = new Set<string>();
    const orderedLines: string[] = [];

    for (const line of pLines) {
      const key = directiveKey(line);
      if (!seen.has(key)) {
        seen.add(key);
        orderedLines.push(line);
      }
    }
    for (const line of sLines) {
      const key = directiveKey(line);
      if (!seen.has(key)) {
        seen.add(key);
        orderedLines.push(line);
      }
    }

    for (const line of orderedLines) {
      merged += line + '\n';
    }
    merged += '\n';
  }

  for (const section of allSections) {
    if (!SECTIONS.includes(section as MemoryDirectiveSection)) {
      const lines = [...(primaryLines.get(section) || []), ...(secondaryLines.get(section) || [])];
      if (lines.length > 0) {
        merged += `## ${section}\n`;
        const seen = new Set<string>();
        for (const line of lines) {
          const key = directiveKey(line);
          if (!seen.has(key)) { seen.add(key); merged += line + '\n'; }
        }
        merged += '\n';
      }
    }
  }

  return merged.trimEnd() + '\n';
}

const FILE_HEADER = `# Global Preferences & Directives

This file is loaded into every Agent0 session. Add directives via "Agent0, remember X".
Remove with "Agent0, forget X". Do not edit the section headers.

`;

export interface DirectivesConfig {
  /** Path to the persistent copy in the memory git repo (e.g., /memory/directives/directives.md) */
  persistPath: string;
  /** Root of the memory git repo for git operations (e.g., /memory) */
  memoryRepoPath: string;
  /** Timeout for NATS requests to daemon (ms) */
  natsTimeoutMs: number;
}

const DEFAULT_CONFIG: DirectivesConfig = {
  persistPath: process.env.DIRECTIVES_PERSIST_PATH || '/memory/directives/directives.md',
  memoryRepoPath: process.env.MEMORY_PATH || '/memory',
  natsTimeoutMs: 5_000,
};

const PULL_COOLDOWN_MS = 60_000; // Only pull from git at most once per 60s

export class DirectivesManager {
  private config: DirectivesConfig;
  private nats: NATSClient;
  private lastPullTimestamp = 0;

  constructor(nats: NATSClient, config: Partial<DirectivesConfig> = {}) {
    this.nats = nats;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Bootstrap: if the daemon has no directives.md, push the persisted git copy.
   * Called once during memory service startup.
   */
  async bootstrap(): Promise<boolean> {
    try {
      this.pullLatest();

      const daemonContent = await this.readFromDaemon();
      const persisted = fs.existsSync(this.config.persistPath)
        ? fs.readFileSync(this.config.persistPath, 'utf-8')
        : null;

      if (daemonContent && persisted) {
        const merged = mergeDirectives(daemonContent, persisted);
        await this.writeToDaemon(merged);
        console.log(`[Directives] Merged daemon + git directives (${merged.length} bytes)`);
      } else if (persisted) {
        await this.writeToDaemon(persisted);
        console.log(`[Directives] Bootstrapped daemon directives.md from git (${persisted.length} bytes)`);
      } else if (!daemonContent) {
        const scaffolded = this.scaffoldContent();
        await this.writeToDaemon(scaffolded);
        console.log('[Directives] No persisted directives.md — starting fresh');
      } else {
        console.log(`[Directives] Daemon has directives.md (${daemonContent.length} bytes), no git copy`);
      }

      return true;
    } catch (err) {
      console.warn('[Directives] Bootstrap failed:', err instanceof Error ? err.message : err);
      return false;
    }
  }

  /**
   * Read the current directives.md content from daemon.
   */
  async read(): Promise<string> {
    try {
      const content = await this.readFromDaemon();
      if (content) return content;
      const scaffolded = this.scaffoldContent();
      await this.writeToDaemon(scaffolded);
      return scaffolded;
    } catch {
      return this.scaffoldContent();
    }
  }

  /**
   * Append a directive entry under the given section.
   */
  async append(entry: string, section: MemoryDirectiveSection = 'General', user?: string): Promise<string> {
    let content = await this.read();

    const date = new Date().toISOString().split('T')[0];
    const attribution = user ? ` — ${user}, ${date}` : ` — ${date}`;
    const line = `- ${entry}${attribution}`;

    const sectionHeader = `## ${section}`;
    const sectionIdx = content.indexOf(sectionHeader);

    if (sectionIdx === -1) {
      content += `\n${sectionHeader}\n${line}\n`;
    } else {
      const afterHeader = sectionIdx + sectionHeader.length;
      const nextSectionIdx = this.findNextSection(content, afterHeader);
      const insertAt = nextSectionIdx !== -1
        ? nextSectionIdx
        : content.length;

      const before = content.slice(0, insertAt).trimEnd();
      const after = content.slice(insertAt);
      content = `${before}\n${line}\n${after}`;
    }

    await this.writeToDaemon(content);
    return line;
  }

  /**
   * Remove the first directive entry that fuzzy-matches the given text.
   * Returns the removed line or null if not found.
   */
  async remove(searchText: string): Promise<string | null> {
    const content = await this.read();
    const lines = content.split('\n');
    const searchLower = searchText.toLowerCase();

    let removedLine: string | null = null;
    const filtered = lines.filter((line) => {
      if (removedLine) return true;
      if (!line.startsWith('- ')) return true;

      const lineLower = line.toLowerCase();
      const entryText = lineLower.replace(/\s*—\s*.*$/, '').replace(/^- /, '');

      if (entryText.includes(searchLower) || searchLower.includes(entryText)) {
        removedLine = line;
        return false;
      }
      return true;
    });

    if (removedLine) {
      await this.writeToDaemon(filtered.join('\n'));
    }
    return removedLine;
  }

  /**
   * Sync the daemon's current content to the persistent git repo (best-effort).
   * Uses pull-merge-push to handle concurrent writes from dev/prod environments.
   */
  async syncToPersist(): Promise<boolean> {
    try {
      const localContent = await this.readFromDaemon();
      if (!localContent) return false;

      const dir = path.dirname(this.config.persistPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      this.pullLatest();

      const gitContent = fs.existsSync(this.config.persistPath)
        ? fs.readFileSync(this.config.persistPath, 'utf-8')
        : null;

      const merged = gitContent ? mergeDirectives(localContent, gitContent) : localContent;

      fs.writeFileSync(this.config.persistPath, merged, 'utf-8');
      await this.writeToDaemon(merged);

      try {
        const relPath = path.relative(this.config.memoryRepoPath, this.config.persistPath);
        const gitCmd = (cmd: string) => `git -C "${this.config.memoryRepoPath}" ${GIT_AUTHOR} ${cmd}`;
        execSync(
          `${gitCmd(`add "${relPath}"`)} && ` +
          `${gitCmd('commit -m "directives: sync directives.md" --no-verify')} && ` +
          `${gitCmd('pull --rebase')} && ` +
          `${gitCmd('push')}`,
          { timeout: 30_000, stdio: 'pipe' }
        );
        console.log('[Directives] Synced to git (merged)');
      } catch (gitErr) {
        const msg = gitErr instanceof Error ? gitErr.message : String(gitErr);
        if (msg.includes('nothing to commit')) {
          return true;
        }
        console.warn('[Directives] Git sync failed (non-fatal):', msg.slice(0, 200));
      }

      return true;
    } catch (err) {
      console.warn('[Directives] Persist failed:', err instanceof Error ? err.message : err);
      return false;
    }
  }

  // ===========================================================================
  // Per-user preferences
  // ===========================================================================

  private userPrefFileName(slackUserId: string): ContextFileName {
    return `user-prefs/${slackUserId}.md` as ContextFileName;
  }

  private userPrefPersistPath(slackUserId: string): string {
    const dir = path.dirname(this.config.persistPath);
    return path.join(dir, 'user-prefs', `${slackUserId}.md`);
  }

  private scaffoldUserPrefContent(slackUserId: string, userName?: string): string {
    const label = userName ? `${userName} (${slackUserId})` : slackUserId;
    return `# Preferences for ${label}\n\n`;
  }

  async readUserPrefs(slackUserId: string): Promise<string> {
    try {
      const res = await this.nats.request<ContextFileReadRequest, ContextFileReadResponse>(
        Topics.contextFileRead(),
        { file: this.userPrefFileName(slackUserId) },
        { timeout: this.config.natsTimeoutMs }
      );
      if (res.success && res.content) return res.content;
      return '';
    } catch {
      return '';
    }
  }

  async appendUserPref(slackUserId: string, entry: string, userName?: string): Promise<string> {
    let content = await this.readUserPrefs(slackUserId);
    if (!content) {
      content = this.scaffoldUserPrefContent(slackUserId, userName);
    }

    const date = new Date().toISOString().split('T')[0];
    const line = `- ${entry} — ${date}`;
    content = content.trimEnd() + '\n' + line + '\n';

    await this.nats.request<ContextFileWriteRequest, ContextFileWriteResponse>(
      Topics.contextFileWrite(),
      { file: this.userPrefFileName(slackUserId), content },
      { timeout: this.config.natsTimeoutMs }
    );
    return line;
  }

  async removeUserPref(slackUserId: string, searchText: string): Promise<string | null> {
    const content = await this.readUserPrefs(slackUserId);
    if (!content) return null;

    const lines = content.split('\n');
    const searchLower = searchText.toLowerCase();
    let removedLine: string | null = null;

    const filtered = lines.filter((line) => {
      if (removedLine) return true;
      if (!line.startsWith('- ')) return true;
      const entryText = line.toLowerCase().replace(/\s*—\s*.*$/, '').replace(/^- /, '');
      if (entryText.includes(searchLower) || searchLower.includes(entryText)) {
        removedLine = line;
        return false;
      }
      return true;
    });

    if (removedLine) {
      await this.nats.request<ContextFileWriteRequest, ContextFileWriteResponse>(
        Topics.contextFileWrite(),
        { file: this.userPrefFileName(slackUserId), content: filtered.join('\n') },
        { timeout: this.config.natsTimeoutMs }
      );
    }
    return removedLine;
  }

  /**
   * Sync a per-user pref file to git.
   * Uses pull-merge-push to handle concurrent writes from dev/prod.
   */
  async syncUserPrefToPersist(slackUserId: string): Promise<boolean> {
    try {
      const localContent = await this.readUserPrefs(slackUserId);
      if (!localContent) return false;

      const persistPath = this.userPrefPersistPath(slackUserId);
      const dir = path.dirname(persistPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      this.pullLatest();

      const gitContent = fs.existsSync(persistPath)
        ? fs.readFileSync(persistPath, 'utf-8')
        : null;

      const merged = gitContent ? this.mergeUserPrefs(localContent, gitContent) : localContent;

      fs.writeFileSync(persistPath, merged, 'utf-8');

      try {
        const relPath = path.relative(this.config.memoryRepoPath, persistPath);
        const gitOpts = { cwd: this.config.memoryRepoPath, timeout: 30_000, stdio: 'pipe' as const };
        const gitArgs = ['-c', 'user.name=agent0-memory-service', '-c', 'user.email=agent0@fanatics.com'];
        execFileSync('git', [...gitArgs, 'add', relPath], gitOpts);
        execFileSync('git', [...gitArgs, 'commit', '-m', `directives: sync ${path.basename(persistPath)}`, '--no-verify'], gitOpts);
        execFileSync('git', [...gitArgs, 'pull', '--rebase'], gitOpts);
        execFileSync('git', [...gitArgs, 'push'], gitOpts);
        console.log(`[Directives] Synced ${path.basename(persistPath)} to git (merged)`);
      } catch (gitErr) {
        const msg = gitErr instanceof Error ? gitErr.message : String(gitErr);
        if (msg.includes('nothing to commit')) return true;
        console.warn('[Directives] User pref git sync failed (non-fatal):', msg.slice(0, 200));
      }
      return true;
    } catch (err) {
      console.warn('[Directives] User pref persist failed:', err instanceof Error ? err.message : err);
      return false;
    }
  }

  /**
   * Bootstrap per-user pref files: push any persisted files from git to daemon.
   */
  async bootstrapUserPrefs(): Promise<void> {
    const userPrefsDir = path.join(path.dirname(this.config.persistPath), 'user-prefs');
    if (!fs.existsSync(userPrefsDir)) return;

    const files = fs.readdirSync(userPrefsDir).filter(f => f.endsWith('.md'));
    for (const file of files) {
      const slackUserId = file.replace('.md', '');
      try {
        const existing = await this.readUserPrefs(slackUserId);
        if (existing) continue;

        const persisted = fs.readFileSync(path.join(userPrefsDir, file), 'utf-8');
        await this.nats.request<ContextFileWriteRequest, ContextFileWriteResponse>(
          Topics.contextFileWrite(),
          { file: this.userPrefFileName(slackUserId), content: persisted },
          { timeout: this.config.natsTimeoutMs }
        );
        console.log(`[Directives] Bootstrapped user-prefs/${file} to daemon`);
      } catch (err) {
        console.warn(`[Directives] Failed to bootstrap user-prefs/${file}:`, err instanceof Error ? err.message : err);
      }
    }
  }

  // ===========================================================================
  // NATS request handler
  // ===========================================================================

  /**
   * Handle a NATS sync-directives request.
   */
  async handleRequest(req: MemorySyncDirectivesRequest): Promise<MemorySyncDirectivesResponse> {
    try {
      // Route to per-user handlers when target is 'user'
      if (req.target === 'user') {
        if (!req.slackUserId) {
          return { success: false, error: 'Missing slackUserId for user preference' };
        }
        switch (req.action) {
          case 'read':
            return { success: true, content: await this.readUserPrefs(req.slackUserId) };
          case 'append': {
            if (!req.entry) return { success: false, error: 'Missing entry' };
            const line = await this.appendUserPref(req.slackUserId, req.entry, req.user);
            await this.syncUserPrefToPersist(req.slackUserId);
            return { success: true, content: line };
          }
          case 'remove': {
            if (!req.entry) return { success: false, error: 'Missing entry for removal' };
            const removed = await this.removeUserPref(req.slackUserId, req.entry);
            if (!removed) return { success: false, error: `No matching preference found for: ${req.entry}` };
            await this.syncUserPrefToPersist(req.slackUserId);
            return { success: true, content: removed };
          }
          default:
            return { success: false, error: `Unknown action: ${req.action}` };
        }
      }

      // Default: global directives (existing behavior)
      switch (req.action) {
        case 'read':
          return { success: true, content: await this.read() };

        case 'refresh': {
          const refreshed = await this.refreshFromGit(req.slackUserId);
          return { success: refreshed };
        }

        case 'append': {
          if (!req.entry) {
            return { success: false, error: 'Missing entry' };
          }
          const line = await this.append(req.entry, req.section || 'General', req.user);
          await this.syncToPersist();
          return { success: true, content: line };
        }

        case 'remove': {
          if (!req.entry) {
            return { success: false, error: 'Missing entry for removal' };
          }
          const removed = await this.remove(req.entry);
          if (!removed) {
            return { success: false, error: `No matching directive found for: ${req.entry}` };
          }
          await this.syncToPersist();
          return { success: true, content: removed };
        }

        default:
          return { success: false, error: `Unknown action: ${req.action}` };
      }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Pull latest from git and merge with daemon's local directives + user prefs.
   * Called at session start to pick up changes from other environments (dev/prod).
   */
  async refreshFromGit(slackUserId?: string): Promise<boolean> {
    try {
      const pulled = this.pullLatest();
      if (!pulled) return true; // cooldown — no new data to merge

      // Merge global directives
      const daemonContent = await this.readFromDaemon();
      const gitContent = fs.existsSync(this.config.persistPath)
        ? fs.readFileSync(this.config.persistPath, 'utf-8')
        : null;

      if (daemonContent && gitContent) {
        const merged = mergeDirectives(daemonContent, gitContent);
        if (merged !== daemonContent) {
          await this.writeToDaemon(merged);
          console.log('[Directives] Refreshed directives from git (new content merged)');
        }
      } else if (gitContent && !daemonContent) {
        await this.writeToDaemon(gitContent);
        console.log('[Directives] Refreshed directives from git (daemon was empty)');
      }

      // Merge user prefs if a specific user is starting the session
      if (slackUserId) {
        const localPrefs = await this.readUserPrefs(slackUserId);
        const prefPath = this.userPrefPersistPath(slackUserId);
        const gitPrefs = fs.existsSync(prefPath)
          ? fs.readFileSync(prefPath, 'utf-8')
          : null;

        if (localPrefs && gitPrefs) {
          const merged = this.mergeUserPrefs(localPrefs, gitPrefs);
          if (merged !== localPrefs) {
            await this.nats.request<ContextFileWriteRequest, ContextFileWriteResponse>(
              Topics.contextFileWrite(),
              { file: this.userPrefFileName(slackUserId), content: merged },
              { timeout: this.config.natsTimeoutMs }
            );
            console.log(`[Directives] Refreshed user-prefs/${slackUserId}.md from git`);
          }
        } else if (gitPrefs && !localPrefs) {
          await this.nats.request<ContextFileWriteRequest, ContextFileWriteResponse>(
            Topics.contextFileWrite(),
            { file: this.userPrefFileName(slackUserId), content: gitPrefs },
            { timeout: this.config.natsTimeoutMs }
          );
          console.log(`[Directives] Loaded user-prefs/${slackUserId}.md from git`);
        }
      }

      return true;
    } catch (err) {
      console.warn('[Directives] Refresh from git failed (non-fatal):', err instanceof Error ? err.message : err);
      return false;
    }
  }

  /**
   * Get approximate token count of the directives file.
   */
  async getApproxTokenCount(): Promise<number> {
    try {
      const content = await this.read();
      return Math.ceil(content.length / 4);
    } catch {
      return 0;
    }
  }

  private async readFromDaemon(): Promise<string | null> {
    const res = await this.nats.request<ContextFileReadRequest, ContextFileReadResponse>(
      Topics.contextFileRead(),
      { file: 'directives.md' },
      { timeout: this.config.natsTimeoutMs }
    );
    if (!res.success) {
      throw new Error(res.error || 'Failed to read from daemon');
    }
    return res.content || null;
  }

  private async writeToDaemon(content: string): Promise<void> {
    const res = await this.nats.request<ContextFileWriteRequest, ContextFileWriteResponse>(
      Topics.contextFileWrite(),
      { file: 'directives.md', content },
      { timeout: this.config.natsTimeoutMs }
    );
    if (!res.success) {
      throw new Error(res.error || 'Failed to write to daemon');
    }
  }

  private scaffoldContent(): string {
    let content = FILE_HEADER;
    for (const section of SECTIONS) {
      content += `## ${section}\n\n`;
    }
    return content;
  }

  private findNextSection(content: string, afterPos: number): number {
    const rest = content.slice(afterPos);
    const match = rest.match(/\n## /);
    return match?.index != null ? afterPos + match.index + 1 : -1;
  }

  /**
   * Pull latest from remote (best-effort, non-fatal).
   * Returns true if a pull was actually performed, false if skipped (cooldown) or failed.
   * Pass force=true to bypass the cooldown (used by bootstrap and syncToPersist).
   */
  private pullLatest(force = false): boolean {
    if (!force && Date.now() - this.lastPullTimestamp < PULL_COOLDOWN_MS) {
      return false;
    }
    try {
      const gitCmd = (cmd: string) => `git -C "${this.config.memoryRepoPath}" ${GIT_AUTHOR} ${cmd}`;
      execSync(gitCmd('pull --rebase'), { timeout: 15_000, stdio: 'pipe' });
      this.lastPullTimestamp = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Merge two user-pref files by taking the union of "- " lines.
   */
  private mergeUserPrefs(primary: string, secondary: string): string {
    const primaryLines = primary.split('\n');
    const secondaryLines = secondary.split('\n');

    const header = primaryLines.find(l => l.startsWith('#')) || secondaryLines.find(l => l.startsWith('#')) || '';
    const seen = new Set<string>();
    const merged: string[] = [];

    for (const line of [...primaryLines, ...secondaryLines]) {
      if (line.startsWith('#')) continue;
      if (!line.startsWith('- ')) continue;
      const key = directiveKey(line);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(line);
      }
    }

    return header + '\n\n' + merged.join('\n') + '\n';
  }
}
