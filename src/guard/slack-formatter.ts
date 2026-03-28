/**
 * Slack Formatter
 *
 * Handles Slack-specific output formatting.
 * Transforms markdown to Slack-friendly format and redacts sensitive data.
 */

export class SlackFormatter {
  /**
   * Redact sensitive data from output
   */
  redactSensitiveData(output: string): string {
    let redacted = output;
    redacted = redacted.replace(/password\s*[=:]\s*['"]?[^\s'"]+['"]?/gi, 'password=***REDACTED***');
    redacted = redacted.replace(/api[_-]?key\s*[=:]\s*['"]?[^\s'"]+['"]?/gi, 'api_key=***REDACTED***');
    redacted = redacted.replace(/bearer\s+[a-zA-Z0-9_-]{20,}/gi, 'Bearer ***REDACTED***');
    redacted = redacted.replace(/(postgres|mysql|mongodb|redis)(:\/\/)[^\s:]+:[^\s@]+@/gi, '$1$2***:***@');
    return redacted;
  }

  /**
   * Transform markdown to Slack-friendly format
   * Handles: tables, headers, bold, links
   */
  transformMarkdownTables(output: string): string {
    let result = output;

    // 1. Transform headers (## Header → *Header*)
    result = result.replace(/^###\s+(.+)$/gm, '*$1*');
    result = result.replace(/^##\s+(.+)$/gm, '*$1*');

    // 2. Transform bold (**text** → *text*)
    result = result.replace(/\*\*([^*]+)\*\*/g, '*$1*');

    // 3. Transform markdown links [text](url) → <url|text>
    result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<$2|$1>');

    // 4. Transform markdown tables to code blocks
    const tableRegex = /(\|[^\n]+\|\n)+/g;

    result = result.replace(tableRegex, (tableMatch) => {
      const lines = tableMatch.trim().split('\n');

      // Check if this is actually a markdown table (has separator row with dashes)
      const hasSeparator = lines.some(line => /^\|[\s\-:|]+\|$/.test(line));
      if (!hasSeparator || lines.length < 3) {
        return tableMatch; // Not a valid table, leave as-is
      }

      // Parse the table
      const rows: string[][] = [];
      for (const line of lines) {
        // Skip separator row
        if (/^\|[\s\-:|]+\|$/.test(line)) continue;

        // Split by | and trim each cell, remove empty first/last from leading/trailing |
        const cells = line.split('|').slice(1, -1).map(c => c.trim());
        if (cells.length > 0) {
          rows.push(cells);
        }
      }

      if (rows.length === 0) return tableMatch;

      // Calculate max width for each column
      const colWidths: number[] = [];
      for (const row of rows) {
        row.forEach((cell, i) => {
          const cleanCell = cell.replace(/\*+/g, '');
          colWidths[i] = Math.max(colWidths[i] || 0, cleanCell.length);
        });
      }

      // Build formatted table with aligned columns
      const formattedLines: string[] = [];
      rows.forEach((row, rowIdx) => {
        const formattedCells = row.map((cell, i) => {
          const cleanCell = cell.replace(/\*+/g, '');
          const isNumber = /^[\d$,.\-%]+$/.test(cleanCell);
          return isNumber
            ? cleanCell.padStart(colWidths[i])
            : cleanCell.padEnd(colWidths[i]);
        });
        formattedLines.push(formattedCells.join('   '));

        // Add separator after header row
        if (rowIdx === 0) {
          const separator = colWidths.map(w => '─'.repeat(w)).join('───');
          formattedLines.push(separator);
        }
      });

      return '```\n' + formattedLines.join('\n') + '\n```\n';
    });

    return result;
  }

  /**
   * Process output for Slack display
   * Applies all transformations: markdown conversion + redaction
   */
  processOutputForSlack(output: string): string {
    let processed = output;
    processed = this.transformMarkdownTables(processed);
    processed = this.redactSensitiveData(processed);
    return processed;
  }
}

// Singleton instance
let slackFormatterInstance: SlackFormatter | null = null;

export function getSlackFormatter(): SlackFormatter {
  if (!slackFormatterInstance) {
    slackFormatterInstance = new SlackFormatter();
  }
  return slackFormatterInstance;
}
