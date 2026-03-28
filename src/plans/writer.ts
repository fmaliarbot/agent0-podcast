/**
 * Plans Repository Utilities
 *
 * Claude creates plans via the fan:create-plan skill.
 * This module only contains utility functions for folder derivation.
 */

/**
 * Derive application folder from Linear team name
 * Parses team names like "[Instant Rips] Backend" -> "instant-rips"
 */
export function getApplicationFolderFromTeamName(teamName: string): string {
  // Extract from bracket pattern: "[Instant Rips] Backend" → "instant-rips"
  const bracketMatch = teamName.match(/\[([^\]]+)\]/);
  if (bracketMatch) {
    return bracketMatch[1].toLowerCase().replace(/\s+/g, '-');
  }

  // Otherwise use first word: "Collecting BE" → "collecting"
  return teamName.split(' ')[0].toLowerCase();
}
