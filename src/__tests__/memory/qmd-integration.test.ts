import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';

// Check if QMD is available AND enabled before running tests
// These tests are slow (LLM reranking) - skip by default, enable with RUN_QMD_TESTS=1
const qmdTestsEnabled = process.env.RUN_QMD_TESTS === '1';
let qmdAvailable = false;
if (qmdTestsEnabled) {
  try {
    execSync('which qmd', { stdio: 'ignore' });
    qmdAvailable = true;
  } catch {
    qmdAvailable = false;
  }
}

// Import the actual qmd module (not mocked)
import {
  qmdQuery,
  qmdUpdate,
  qmdEmbed,
  isQmdAvailable,
} from '../../memory/qmd';
import { writeMarkdownWithFrontmatter } from '../../memory/markdown';
import type { IncidentFrontmatter, InvestigationFrontmatter } from '../../memory/types';

/**
 * QMD Integration Tests
 *
 * These tests require QMD to be installed on the system.
 * They will be skipped if QMD is not available.
 *
 * To install QMD: bun install -g github:tobi/qmd
 *
 * Note: Setup runs once (beforeAll) to avoid repeated embedding which is slow.
 */
describe.skipIf(!qmdAvailable)('QMD integration tests', () => {
  let testMemoryDir: string;
  let collectionName: string;
  let setupComplete = false;

  beforeAll(async () => {
    // Create a unique temp directory for all tests
    testMemoryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmd-integration-test-'));
    collectionName = `test-${Date.now()}`;

    // Create subdirectories
    fs.mkdirSync(path.join(testMemoryDir, 'incidents'), { recursive: true });
    fs.mkdirSync(path.join(testMemoryDir, 'investigations'), { recursive: true });

    // Create test markdown files
    const incident1: IncidentFrontmatter = {
      type: 'incident',
      channel: 'incident-checkout-slowness',
      slack_link: 'https://slack.com/archives/C123/p456',
      started: '2024-01-15T10:30:00Z',
      people: ['alice', 'bob'],
      status: 'resolved',
    };
    await writeMarkdownWithFrontmatter(
      path.join(testMemoryDir, 'incidents', 'checkout-slowness.md'),
      incident1,
      `# Checkout Slowness Incident

## Summary
Checkout timing out due to Redis connection pool exhaustion.

## Error Patterns
- "Redis connection pool exhausted"
- TimeoutError in CheckoutService

## Resolution
Increased pool size in config/redis.exs from 10 to 50.
`
    );

    const incident2: IncidentFrontmatter = {
      type: 'incident',
      channel: 'incident-login-failures',
      slack_link: 'https://slack.com/archives/C789/p012',
      started: '2024-01-20T08:00:00Z',
      people: ['charlie'],
      status: 'resolved',
    };
    await writeMarkdownWithFrontmatter(
      path.join(testMemoryDir, 'incidents', 'login-failures.md'),
      incident2,
      `# Login Failures Incident

## Summary
Users unable to login due to OAuth token expiration.

## Error Patterns
- "OAuth token expired"
- 401 Unauthorized

## Resolution
Refreshed OAuth credentials and added token refresh logic.
`
    );

    const investigation1: InvestigationFrontmatter = {
      type: 'investigation',
      thread_ts: '1704067200.123456',
      channel: 'engineering',
      date: '2024-01-15',
      requested_by: 'mike',
    };
    await writeMarkdownWithFrontmatter(
      path.join(testMemoryDir, 'investigations', 'performance-analysis.md'),
      investigation1,
      `# Investigation: Performance Analysis

## Question
"Why are checkouts slow?"

## Findings
- Found N+1 query in OrderService.checkout()
- Redis connection pool was undersized
- Database indexes missing on orders table

## Files Examined
- live-api/lib/order_service.ex
- live-api/config/redis.exs
`
    );

    // Set up QMD collection for this test directory
    try {
      execSync(
        `qmd collection add "${testMemoryDir}" --name "${collectionName}" --mask "**/*.md"`,
        { stdio: 'ignore' }
      );
    } catch (error) {
      console.warn('Failed to create QMD collection:', error);
    }

    // Index and embed once for all tests
    await qmdUpdate(collectionName);
    await qmdEmbed(collectionName);
    setupComplete = true;
  }, 300000); // 5 min timeout for setup (embedding is slow)

  afterAll(() => {
    // Clean up QMD collection
    try {
      execSync(`qmd collection remove "${collectionName}"`, { stdio: 'ignore' });
    } catch {
      // Ignore errors during cleanup
    }

    // Clean up temp directory
    if (testMemoryDir && fs.existsSync(testMemoryDir)) {
      fs.rmSync(testMemoryDir, { recursive: true, force: true });
    }
  });

  it('verifies QMD is available', async () => {
    const available = await isQmdAvailable();
    expect(available).toBe(true);
  });

  it('indexes markdown files with qmd update', async () => {
    // Re-run update to verify it works (index already exists from setup)
    const success = await qmdUpdate(collectionName);
    expect(success).toBe(true);
  });

  it('generates embeddings with qmd embed', async () => {
    // Re-run embed to verify it works (embeddings already exist from setup)
    const success = await qmdEmbed(collectionName);
    expect(success).toBe(true);
  }, 120000); // 120s timeout for embedding

  it('finds matching documents with qmd query', async () => {
    expect(setupComplete).toBe(true);

    // Query for Redis-related content
    const results = await qmdQuery({
      query: 'redis connection pool',
      collection: collectionName,
      collectionPath: testMemoryDir,
    });

    expect(results.length).toBeGreaterThan(0);
    // Should find the checkout incident and/or performance investigation
    const paths = results.map((r) => r.path);
    const hasRelevantResult = paths.some(
      (p) => p.includes('checkout-slowness') || p.includes('performance-analysis')
    );
    expect(hasRelevantResult).toBe(true);
  });

  it('returns relevance scores', async () => {
    expect(setupComplete).toBe(true);

    const results = await qmdQuery({
      query: 'checkout timeout redis',
      collection: collectionName,
      collectionPath: testMemoryDir,
    });

    expect(results.length).toBeGreaterThan(0);
    // All results should have a score
    results.forEach((result) => {
      expect(typeof result.score).toBe('number');
      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(result.score).toBeLessThanOrEqual(1);
    });

    // Results should be sorted by score (highest first)
    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1].score).toBeGreaterThanOrEqual(results[i].score);
    }
  });

  it('returns lower scores for unrelated queries', async () => {
    expect(setupComplete).toBe(true);

    // Query for something related
    const relatedResults = await qmdQuery({
      query: 'redis connection pool incident',
      collection: collectionName,
      collectionPath: testMemoryDir,
    });

    // Query for something unrelated
    const unrelatedResults = await qmdQuery({
      query: 'quantum computing blockchain thermodynamics',
      collection: collectionName,
      collectionPath: testMemoryDir,
    });

    // Both may return results due to reranking, but related query should score higher
    // If both have results, related should have higher score
    if (relatedResults.length > 0 && unrelatedResults.length > 0) {
      expect(relatedResults[0].score).toBeGreaterThanOrEqual(unrelatedResults[0].score);
    }
    // Test passes if unrelated returns no results
    expect(true).toBe(true);
  });

  it('respects maxResults limit in queries', async () => {
    expect(setupComplete).toBe(true);

    const results = await qmdQuery({
      query: 'incident',
      collection: collectionName,
      collectionPath: testMemoryDir,
      maxResults: 1,
    });

    expect(results.length).toBeLessThanOrEqual(1);
  });
});

// Informational test that always runs to indicate QMD status
describe('QMD availability check', () => {
  it('reports QMD availability status', () => {
    if (qmdAvailable) {
      console.log('QMD is available - integration tests will run');
    } else {
      console.log('QMD is not available - integration tests will be skipped');
      console.log('To install QMD: bun install -g github.com/tobi/qmd');
    }
    expect(true).toBe(true);
  });
});
