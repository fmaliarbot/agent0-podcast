import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { Readable } from 'stream';

// Mock child_process before importing qmd module
vi.mock('child_process', () => ({
  spawn: vi.fn(),
  execSync: vi.fn(),
}));

// Import after mocking
import {
  qmdQuery,
  qmdUpdate,
  qmdEmbed,
  isQmdAvailable,
} from '../../memory/qmd';
import { execSync } from 'child_process';

/**
 * Helper to create a mock child process
 */
function createMockProcess(
  stdout: string,
  stderr: string = '',
  exitCode: number = 0
): ChildProcess {
  const emitter = new EventEmitter();

  // Create readable streams
  const stdoutStream = new Readable({ read() {} });
  const stderrStream = new Readable({ read() {} });

  // Create a partial mock that has the required properties
  const proc = Object.assign(emitter, {
    stdout: stdoutStream,
    stderr: stderrStream,
    stdin: null,
    stdio: [null, stdoutStream, stderrStream] as const,
    pid: 12345,
    killed: false,
    connected: true,
    exitCode: null,
    signalCode: null,
    spawnargs: [],
    spawnfile: '',
    kill: () => true,
    send: () => true,
    disconnect: () => {},
    unref: () => {},
    ref: () => {},
    [Symbol.dispose]: () => {},
  }) as unknown as ChildProcess;

  // Emit data and close after a tick
  setImmediate(() => {
    if (stdout) stdoutStream.push(stdout);
    stdoutStream.push(null);

    if (stderr) stderrStream.push(stderr);
    stderrStream.push(null);

    emitter.emit('close', exitCode);
  });

  return proc;
}

describe('QMD CLI wrapper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('qmdQuery', () => {
    it('calls qmd with correct arguments', async () => {
      const mockSpawn = vi.mocked(spawn);
      // QMD returns raw format with file as qmd://collection/path
      const mockOutput = JSON.stringify([
        { docid: '1', file: 'qmd://agent0-memory/incidents/test.md', score: 0.95, snippet: 'Redis timeout' },
      ]);
      mockSpawn.mockReturnValue(createMockProcess(mockOutput));

      await qmdQuery({ query: 'redis timeout', collection: 'agent0-memory' });

      expect(mockSpawn).toHaveBeenCalledWith(
        'qmd',
        expect.arrayContaining(['query', 'redis timeout']),
        expect.any(Object)
      );
    });

    it('parses JSON output correctly', async () => {
      const mockSpawn = vi.mocked(spawn);
      // QMD returns raw format with file as qmd://collection/path
      const mockOutput = JSON.stringify([
        { docid: '1', file: 'qmd://test/incidents/incident1.md', score: 0.95, snippet: 'Error in checkout' },
        { docid: '2', file: 'qmd://test/investigations/inv1.md', score: 0.72, snippet: 'N+1 query found' },
      ]);
      mockSpawn.mockReturnValue(createMockProcess(mockOutput));

      const results = await qmdQuery({ query: 'checkout error', collectionPath: '/memory' });

      expect(results).toHaveLength(2);
      expect(results[0].path).toBe('/memory/incidents/incident1.md');
      expect(results[0].score).toBe(0.95);
      expect(results[0].snippet).toBe('Error in checkout');
      expect(results[1].path).toBe('/memory/investigations/inv1.md');
      expect(results[1].score).toBe(0.72);
    });

    it('returns empty array for no matches', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('[]'));

      const results = await qmdQuery({ query: 'nonexistent topic' });

      expect(results).toEqual([]);
    });

    it('respects maxResults limit', async () => {
      const mockSpawn = vi.mocked(spawn);
      // QMD returns raw format with file as qmd://collection/path
      const mockOutput = JSON.stringify([
        { docid: '1', file: 'qmd://test/1.md', score: 0.9 },
        { docid: '2', file: 'qmd://test/2.md', score: 0.8 },
        { docid: '3', file: 'qmd://test/3.md', score: 0.7 },
        { docid: '4', file: 'qmd://test/4.md', score: 0.6 },
        { docid: '5', file: 'qmd://test/5.md', score: 0.5 },
      ]);
      mockSpawn.mockReturnValue(createMockProcess(mockOutput));

      const results = await qmdQuery({ query: 'test', maxResults: 3, collectionPath: '/memory' });

      expect(results).toHaveLength(3);
      expect(results[0].path).toBe('/memory/1.md');
      expect(results[2].path).toBe('/memory/3.md');
    });

    it('handles spawn error gracefully', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('', 'qmd: command not found', 127));

      const results = await qmdQuery({ query: 'test' });

      expect(results).toEqual([]);
    });

    it('handles invalid JSON output gracefully', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('not valid json'));

      const results = await qmdQuery({ query: 'test' });

      expect(results).toEqual([]);
    });

    it('includes collection flag when specified', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('[]'));

      await qmdQuery({ query: 'test', collection: 'my-collection' });

      expect(mockSpawn).toHaveBeenCalledWith(
        'qmd',
        expect.arrayContaining(['--collection', 'my-collection']),
        expect.any(Object)
      );
    });
  });

  describe('qmdUpdate', () => {
    it('calls qmd update with collection name', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('Updated 10 files'));

      await qmdUpdate('agent0-memory');

      expect(mockSpawn).toHaveBeenCalledWith(
        'qmd',
        expect.arrayContaining(['update', '--collection', 'agent0-memory']),
        expect.any(Object)
      );
    });

    it('handles errors gracefully', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('', 'Collection not found', 1));

      // Should not throw
      await expect(qmdUpdate('nonexistent')).resolves.not.toThrow();
    });

    it('returns true on success', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('Updated 5 files'));

      const result = await qmdUpdate('agent0-memory');

      expect(result).toBe(true);
    });

    it('returns false on failure', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('', 'Error', 1));

      const result = await qmdUpdate('agent0-memory');

      expect(result).toBe(false);
    });
  });

  describe('qmdEmbed', () => {
    it('calls qmd embed with collection name', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('Embedded 10 documents'));

      await qmdEmbed('agent0-memory');

      expect(mockSpawn).toHaveBeenCalledWith(
        'qmd',
        expect.arrayContaining(['embed', '--collection', 'agent0-memory']),
        expect.any(Object)
      );
    });

    it('handles errors gracefully', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('', 'Embedding failed', 1));

      // Should not throw
      await expect(qmdEmbed('agent0-memory')).resolves.not.toThrow();
    });

    it('returns true on success', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('Embedded 5 documents'));

      const result = await qmdEmbed('agent0-memory');

      expect(result).toBe(true);
    });

    it('returns false on failure', async () => {
      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(createMockProcess('', 'Error', 1));

      const result = await qmdEmbed('agent0-memory');

      expect(result).toBe(false);
    });
  });

  describe('isQmdAvailable', () => {
    it('returns true when which finds qmd', async () => {
      const mockExecSync = vi.mocked(execSync);
      // execSync with encoding: 'utf-8' returns a string
      mockExecSync.mockReturnValue('/usr/local/bin/qmd\n');

      const result = await isQmdAvailable();

      expect(result).toBe(true);
      expect(mockExecSync).toHaveBeenCalledWith('which qmd', expect.any(Object));
    });

    it('returns false when which fails', async () => {
      const mockExecSync = vi.mocked(execSync);
      mockExecSync.mockImplementation(() => {
        throw new Error('qmd not found');
      });

      const result = await isQmdAvailable();

      expect(result).toBe(false);
    });

    it('returns false for empty which output', async () => {
      const mockExecSync = vi.mocked(execSync);
      // execSync with encoding: 'utf-8' returns a string
      mockExecSync.mockReturnValue('');

      const result = await isQmdAvailable();

      expect(result).toBe(false);
    });
  });
});
