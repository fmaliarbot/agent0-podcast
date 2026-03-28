/**
 * QMD CLI wrapper
 *
 * Wraps the QMD command-line tool for:
 * - query: Search for relevant documents
 * - update: Update the search index
 * - embed: Generate embeddings for documents
 *
 * QMD provides BM25 + vector search + LLM reranking.
 */

import { spawn, execSync } from 'child_process';
import type { QmdQueryOptions, QmdResult, QmdRawResult } from './types';

/**
 * Whether QMD embedding is enabled (off by default).
 * Set QMD_EMBED_ENABLED=true to enable vector embedding generation.
 * BM25 keyword search (qmdSearch) works without embeddings.
 */
export function isEmbedEnabled(): boolean {
  return process.env.QMD_EMBED_ENABLED === 'true';
}

/**
 * Check if QMD is available on the system
 */
export async function isQmdAvailable(): Promise<boolean> {
  try {
    const result = execSync('which qmd', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    return result.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Execute a QMD command and return stdout.
 * When logLabel is set, stderr is logged line-by-line (QMD often prints progress to stderr).
 */
async function executeQmd(
  args: string[],
  logLabel?: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const proc = spawn('qmd', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout?.on('data', (data) => {
      const s = data.toString();
      stdout += s;
      if (logLabel && s.trim()) {
        s.split('\n').filter((l: string) => l.trim()).forEach((l: string) => console.log(`[QMD ${logLabel}]`, l));
      }
    });

    proc.stderr?.on('data', (data) => {
      const s = data.toString();
      stderr += s;
      if (logLabel && s.trim()) {
        s.split('\n').filter((l: string) => l.trim()).forEach((l: string) => console.log(`[QMD ${logLabel}]`, l));
      }
    });

    proc.on('close', (code) => {
      resolve({
        stdout,
        stderr,
        exitCode: code ?? 1,
      });
    });

    proc.on('error', () => {
      resolve({
        stdout: '',
        stderr: '',
        exitCode: 1,
      });
    });
  });
}

/**
 * Transform a qmd:// URL to a filesystem path
 *
 * QMD returns files as qmd://collection/path which we need to resolve
 * to an actual filesystem path.
 *
 * @param qmdUrl - URL in format qmd://collection/relative/path
 * @param collectionPath - The base path of the collection
 * @returns Filesystem path
 */
function qmdUrlToPath(qmdUrl: string, collectionPath?: string): string {
  // Format: qmd://collection-name/relative/path
  const match = qmdUrl.match(/^qmd:\/\/[^/]+\/(.+)$/);
  if (match && collectionPath) {
    // Return the full path by joining collection path with relative path
    return `${collectionPath}/${match[1]}`;
  }
  // If we can't parse it, return the relative part or the original
  if (match) {
    return match[1];
  }
  return qmdUrl;
}

/**
 * Parse QMD JSON output (shared by query and search).
 */
function parseQmdJsonOutput(
  stdout: string,
  options: { collectionPath?: string; maxResults?: number }
): QmdResult[] {
  try {
    const rawResults = JSON.parse(stdout) as QmdRawResult[];
    const results: QmdResult[] = rawResults.map((raw) => ({
      path: qmdUrlToPath(raw.file, options.collectionPath),
      score: raw.score,
      snippet: raw.snippet,
      title: raw.title,
    }));
    if (options.maxResults && results.length > options.maxResults) {
      return results.slice(0, options.maxResults);
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * BM25 keyword search (fast, no LLM). Use this for daemon-search so we return
 * results within the handler timeout. qmd query does expansion + reranking and
 * often times out or fails on model download.
 *
 * @param options - Same as qmdQuery
 * @returns Array of search results sorted by relevance
 */
export async function qmdSearch(options: QmdQueryOptions): Promise<QmdResult[]> {
  const args = ['search', options.query];
  if (options.collection) {
    args.push('--collection', options.collection);
  }
  args.push('--json');
  const { stdout, exitCode } = await executeQmd(args);
  if (exitCode !== 0) return [];
  return parseQmdJsonOutput(stdout, options);
}

/**
 * Hybrid search with query expansion + LLM reranking (best quality, slow).
 * Often times out or fails if expansion/reranker models are missing or cold.
 *
 * @param options - Query options
 * @returns Array of search results sorted by relevance
 */
export async function qmdQuery(options: QmdQueryOptions): Promise<QmdResult[]> {
  const args = ['query', options.query];
  if (options.collection) {
    args.push('--collection', options.collection);
  }
  args.push('--json');
  const { stdout, exitCode } = await executeQmd(args);
  if (exitCode !== 0) return [];
  return parseQmdJsonOutput(stdout, options);
}

/**
 * Update the QMD index for a collection
 *
 * @param collection - Collection name to update
 * @returns true if successful, false otherwise
 */
export async function qmdUpdate(collection: string): Promise<boolean> {
  const args = ['update', '--collection', collection];
  const { exitCode } = await executeQmd(args, 'update');
  return exitCode === 0;
}

/**
 * Generate embeddings for a collection
 *
 * @param collection - Collection name to embed
 * @returns true if successful, false otherwise
 */
export async function qmdEmbed(collection: string): Promise<boolean> {
  const args = ['embed', '--collection', collection];
  const { exitCode } = await executeQmd(args, 'embed');
  return exitCode === 0;
}

/**
 * Update index and generate embeddings in one operation
 *
 * @param collection - Collection name
 * @returns true if both operations succeed
 */
export async function qmdRefresh(collection: string): Promise<boolean> {
  const updateSuccess = await qmdUpdate(collection);
  if (!updateSuccess) {
    return false;
  }

  if (!isEmbedEnabled()) {
    return true;
  }

  return await qmdEmbed(collection);
}

/**
 * Ensure a QMD collection exists for the given path (idempotent).
 * If the collection already exists, this may no-op or overwrite config.
 * Call before qmdUpdate/qmdEmbed when bootstrapping from an existing repo.
 *
 * @param collectionName - Collection name (e.g. agent0-memory)
 * @param collectionPath - Full path to the directory containing markdown files
 * @returns true if collection is ready (add succeeded or already existed)
 */
export async function qmdEnsureCollection(
  collectionName: string,
  collectionPath: string
): Promise<boolean> {
  const args = [
    'collection',
    'add',
    collectionPath,
    '--name',
    collectionName,
    '--mask',
    '**/*.md',
  ];
  const { exitCode } = await executeQmd(args, 'collection-add');
  // Exit 0 = added; non-zero may mean "already exists" or error - caller can still try update
  return exitCode === 0;
}
