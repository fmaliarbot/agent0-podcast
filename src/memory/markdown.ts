/**
 * Markdown utilities for memory system
 *
 * Handles parsing and writing markdown files with YAML frontmatter
 * using the gray-matter library.
 */

import * as fs from 'fs';
import * as path from 'path';
import matter from 'gray-matter';
import type { MemoryFrontmatter, ParsedMemory } from './types';

/**
 * Parse a markdown file with YAML frontmatter
 *
 * @param filePath - Absolute path to the markdown file
 * @returns Parsed memory with frontmatter and content, or null if invalid
 */
export async function parseMarkdownWithFrontmatter(
  filePath: string
): Promise<ParsedMemory | null> {
  try {
    // Check if file exists
    if (!fs.existsSync(filePath)) {
      return null;
    }

    // Read file content
    const fileContent = fs.readFileSync(filePath, 'utf-8');

    // Parse with gray-matter
    const parsed = matter(fileContent);

    // Validate frontmatter has required 'type' field
    if (!parsed.data || !parsed.data.type) {
      return null;
    }

    // Validate type is one of the expected values
    const validTypes = ['incident', 'investigation', 'thread', 'conversation'];
    if (!validTypes.includes(parsed.data.type)) {
      return null;
    }

    return {
      frontmatter: parsed.data as MemoryFrontmatter,
      content: parsed.content,
      filePath,
    };
  } catch (error) {
    // Return null for any parsing errors (invalid YAML, etc.)
    return null;
  }
}

/**
 * Write a markdown file with YAML frontmatter
 *
 * @param filePath - Absolute path to write the file
 * @param frontmatter - YAML frontmatter data
 * @param content - Markdown content (without frontmatter)
 */
export async function writeMarkdownWithFrontmatter(
  filePath: string,
  frontmatter: MemoryFrontmatter,
  content: string
): Promise<void> {
  // Ensure parent directory exists
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Create the file content with frontmatter
  const fileContent = matter.stringify(content, frontmatter);

  // Write the file
  fs.writeFileSync(filePath, fileContent, 'utf-8');
}

/**
 * Read all markdown files from a directory
 *
 * @param dirPath - Directory to read from
 * @returns Array of parsed memories
 */
export async function readAllMarkdownFiles(dirPath: string): Promise<ParsedMemory[]> {
  const memories: ParsedMemory[] = [];

  if (!fs.existsSync(dirPath)) {
    return memories;
  }

  const files = fs.readdirSync(dirPath);

  for (const file of files) {
    if (!file.endsWith('.md')) {
      continue;
    }

    const filePath = path.join(dirPath, file);
    const parsed = await parseMarkdownWithFrontmatter(filePath);

    if (parsed) {
      memories.push(parsed);
    }
  }

  return memories;
}

/**
 * Generate a filename from frontmatter
 *
 * For incidents: use channel name (sanitized)
 * For investigations/threads: use thread_ts
 * For conversations: use channel + cluster_id
 */
export function generateFilename(frontmatter: MemoryFrontmatter): string {
  if (frontmatter.type === 'incident') {
    // Sanitize channel name for filename
    const sanitized = frontmatter.channel
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    return `${sanitized}.md`;
  } else if (frontmatter.type === 'investigation' || frontmatter.type === 'thread') {
    // Use thread_ts for investigations and threads
    return `${frontmatter.thread_ts}.md`;
  } else {
    // For conversations, use channel + timestamp
    const sanitized = frontmatter.channel
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    return `${sanitized}-conversation.md`;
  }
}
