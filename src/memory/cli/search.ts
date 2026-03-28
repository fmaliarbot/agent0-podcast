#!/usr/bin/env ts-node
/**
 * Memory Search CLI
 *
 * Search the memory system from the command line.
 *
 * Usage:
 *   npm run memory:search "your search query"
 *   npx ts-node src/memory/cli/search.ts "your search query"
 */

import { qmdQuery, isQmdAvailable } from '../qmd';
import { parseMarkdownWithFrontmatter } from '../markdown';
import { getMemoryConfig } from '../types';

async function main() {
  const query = process.argv.slice(2).join(' ');

  if (!query) {
    console.error('Usage: npm run memory:search "your search query"');
    process.exit(1);
  }

  // Check if QMD is available
  const qmdAvail = await isQmdAvailable();
  if (!qmdAvail) {
    console.error('Error: QMD is not installed or not in PATH');
    console.error('Install with: bun install -g github.com/tobi/qmd');
    process.exit(1);
  }

  const config = getMemoryConfig();

  console.log(`Searching for: "${query}"`);
  console.log(`Collection: ${config.qmdCollectionName}`);
  console.log(`Max results: ${config.maxResults}`);
  console.log('---');

  // Query QMD
  const results = await qmdQuery({
    query,
    collection: config.qmdCollectionName,
    maxResults: config.maxResults,
  });

  if (results.length === 0) {
    console.log('No results found.');
    return;
  }

  console.log(`Found ${results.length} result(s):\n`);

  // Display each result with frontmatter
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    console.log(`[${i + 1}] Score: ${(result.score * 100).toFixed(1)}%`);
    console.log(`    File: ${result.path}`);

    // Try to parse frontmatter for more details
    const parsed = await parseMarkdownWithFrontmatter(result.path);
    if (parsed) {
      console.log(`    Type: ${parsed.frontmatter.type}`);
      if (parsed.frontmatter.type === 'incident') {
        console.log(`    Channel: ${parsed.frontmatter.channel}`);
        if (parsed.frontmatter.status) {
          console.log(`    Status: ${parsed.frontmatter.status}`);
        }
      } else if (parsed.frontmatter.type === 'investigation' || parsed.frontmatter.type === 'thread') {
        console.log(`    Thread: ${parsed.frontmatter.thread_ts}`);
        console.log(`    Channel: ${parsed.frontmatter.channel}`);
      } else {
        console.log(`    Channel: ${parsed.frontmatter.channel}`);
      }
      if (parsed.frontmatter.slack_link) {
        console.log(`    Slack: ${parsed.frontmatter.slack_link}`);
      }
    }

    if (result.snippet) {
      console.log(`    Snippet: ${result.snippet.substring(0, 100)}...`);
    }

    console.log('');
  }
}

main().catch((error) => {
  console.error('Error:', error.message);
  process.exit(1);
});
