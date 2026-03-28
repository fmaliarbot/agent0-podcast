/**
 * PR URL Extractor Utilities
 *
 * Extracts Pull Request URLs from Claude's output.
 * Supports GitHub (github.com) and Bitbucket (bitbucket.org).
 */

// GitHub: https://github.com/org/repo/pull/123
const GITHUB_PR_PATTERN = /https:\/\/github\.com\/[^\s)}\]>]+\/pull\/\d+/g;
// Bitbucket: https://bitbucket.org/workspace/repo/pull-requests/123
const BITBUCKET_PR_PATTERN = /https:\/\/bitbucket\.org\/[^\s)}\]>]+\/pull-requests\/\d+/g;

/**
 * Check if a URL is from the plans repo (should be excluded from implementation PR detection)
 */
function isPlansRepo(url: string): boolean {
  return /github\.com\/[^/]+\/plans\/pull\//.test(url);
}

/**
 * Match all PR URLs (GitHub + Bitbucket) in text, excluding plans repo.
 */
function findAllPrUrls(output: string): string[] {
  const urls: string[] = [];

  for (const match of output.matchAll(GITHUB_PR_PATTERN)) {
    if (!isPlansRepo(match[0])) {
      urls.push(match[0]);
    }
  }
  for (const match of output.matchAll(BITBUCKET_PR_PATTERN)) {
    urls.push(match[0]);
  }

  return urls;
}

/**
 * Extract a PR URL from text output.
 *
 * Looks for patterns like:
 * - "PR: https://github.com/org/repo/pull/123"
 * - "PR: https://bitbucket.org/workspace/repo/pull-requests/123"
 * - "Pull Request: <url>"
 * - "Created PR at <url>"
 * - Just the URL on its own line
 *
 * Excludes plans repo URLs (those are plan PRs, not implementation PRs).
 *
 * @param output - Text to search for PR URL
 * @returns The PR URL or undefined if not found
 */
export function extractPrUrl(output: string): string | undefined {
  // Pattern 1: "PR:" or "Pull Request:" prefix (GitHub)
  const ghPrefixMatch = output.match(/(?:PR|Pull Request)[:\s]+\s*(https:\/\/github\.com\/[^\s]+\/pull\/\d+)/i);
  if (ghPrefixMatch && !isPlansRepo(ghPrefixMatch[1])) {
    return ghPrefixMatch[1];
  }

  // Pattern 1b: "PR:" or "Pull Request:" prefix (Bitbucket)
  const bbPrefixMatch = output.match(/(?:PR|Pull Request)[:\s]+\s*(https:\/\/bitbucket\.org\/[^\s]+\/pull-requests\/\d+)/i);
  if (bbPrefixMatch) {
    return bbPrefixMatch[1];
  }

  // Pattern 2: "Created PR" or "Created pull request" (GitHub)
  const ghCreatedMatch = output.match(/[Cc]reated\s+(?:PR|pull request)\s+(?:at\s+)?(https:\/\/github\.com\/[^\s]+\/pull\/\d+)/i);
  if (ghCreatedMatch && !isPlansRepo(ghCreatedMatch[1])) {
    return ghCreatedMatch[1];
  }

  // Pattern 2b: "Created PR" or "Created pull request" (Bitbucket)
  const bbCreatedMatch = output.match(/[Cc]reated\s+(?:PR|pull request)\s+(?:at\s+)?(https:\/\/bitbucket\.org\/[^\s]+\/pull-requests\/\d+)/i);
  if (bbCreatedMatch) {
    return bbCreatedMatch[1];
  }

  // Pattern 3: Any PR URL in the output - find first non-plans URL
  const allUrls = findAllPrUrls(output);
  if (allUrls.length > 0) {
    return allUrls[0];
  }

  return undefined;
}

/**
 * Extract multiple PR URLs from text output.
 *
 * Useful when multiple PRs are created (multi-repo changes).
 * Excludes plans repo URLs.
 *
 * @param output - Text to search for PR URLs
 * @returns Array of PR URLs (may be empty)
 */
export function extractAllPrUrls(output: string): string[] {
  return [...new Set(findAllPrUrls(output))];
}

/**
 * Parse a PR URL into its components.
 * Supports both GitHub and Bitbucket URLs.
 *
 * @param url - PR URL (GitHub or Bitbucket)
 * @returns Parsed components or null if invalid
 */
export function parsePrUrl(url: string): { org: string; repo: string; number: number } | null {
  // GitHub: https://github.com/org/repo/pull/123
  const ghMatch = url.match(/https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (ghMatch) {
    return { org: ghMatch[1], repo: ghMatch[2], number: parseInt(ghMatch[3], 10) };
  }

  // Bitbucket: https://bitbucket.org/workspace/repo/pull-requests/123
  const bbMatch = url.match(/https:\/\/bitbucket\.org\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)/);
  if (bbMatch) {
    return { org: bbMatch[1], repo: bbMatch[2], number: parseInt(bbMatch[3], 10) };
  }

  return null;
}
