/**
 * Plan Parser Utilities
 *
 * Extracts structured implementation plans from Claude's output.
 */

import type { AppContext } from '../nats/types';

export interface ParsedPlan {
  title: string;
  slug: string;
  problem: string;
  overview?: string;
  affectedFiles: string[];
  steps: Array<{ order: number; description: string; repo?: string; details?: string }>;
  testingPlan: string;
  repos: AppContext[];
}

/**
 * Parse implementation plan JSON from Claude's output.
 *
 * Looks for JSON in:
 * 1. Markdown code block (```json ... ```)
 * 2. Raw JSON object with required fields
 *
 * @param output - Claude's raw output text
 * @returns Parsed plan object or null if not found/invalid
 */
export function parsePlanFromOutput(output: string): ParsedPlan | null {
  try {
    // First, try to find JSON in a markdown code block
    const jsonMatch = output.match(/```json\s*([\s\S]*?)\s*```/);
    if (jsonMatch) {
      return validateAndParsePlan(jsonMatch[1]);
    }

    // Fall back to finding raw JSON with required fields
    const rawJsonMatch = output.match(/\{[\s\S]*"title"[\s\S]*"repos"[\s\S]*\}/);
    if (rawJsonMatch) {
      return validateAndParsePlan(rawJsonMatch[0]);
    }

    console.error('[PlanParser] No JSON plan found in output');
    return null;
  } catch (error) {
    console.error('[PlanParser] Failed to parse plan JSON:', error);
    return null;
  }
}

/**
 * Validate and parse JSON string into a plan object.
 */
function validateAndParsePlan(jsonString: string): ParsedPlan | null {
  try {
    const parsed = JSON.parse(jsonString);

    // Validate required fields
    if (!parsed.title || !parsed.repos || !Array.isArray(parsed.repos)) {
      console.error('[PlanParser] Missing required fields: title, repos');
      return null;
    }

    return {
      title: parsed.title,
      slug: parsed.slug || slugify(parsed.title),
      problem: parsed.problem || '',
      overview: parsed.overview,
      affectedFiles: parsed.affectedFiles || [],
      steps: parsed.steps || [],
      testingPlan: parsed.testingPlan || '',
      repos: parsed.repos,
    };
  } catch (error) {
    console.error('[PlanParser] Invalid JSON:', error);
    return null;
  }
}

/**
 * Convert a title to a URL-safe slug.
 */
function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 50);
}
