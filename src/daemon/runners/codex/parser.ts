/**
 * Codex CLI Output Parser
 *
 * Parses JSONL output format from Codex CLI (--json flag).
 */

import { RunnerChunk } from '../types';

/**
 * Parse JSONL output from Codex CLI
 *
 * Codex CLI output format:
 * - {"type":"thread.started","thread_id":"..."}
 * - {"type":"turn.started"}
 * - {"type":"item.completed","item":{"id":"...","type":"reasoning|agent_message|tool_call|tool_output","text":"..."}}
 * - {"type":"turn.completed","usage":{...}}
 */
export function parseCodexJson(json: any): RunnerChunk | null {
  // Thread start - capture thread_id for resume capability
  if (json.type === 'thread.started' && json.thread_id) {
    return {
      type: 'status',
      content: json.thread_id,
      timestamp: new Date(),
    };
  }

  // Item completed - main content
  if (json.type === 'item.completed' && json.item) {
    const item = json.item;

    // Agent message - the actual response text
    if (item.type === 'agent_message' && item.text) {
      return {
        type: 'text',
        content: item.text,
        timestamp: new Date(),
      };
    }

    // Reasoning - show as text (useful for monitoring progress)
    if (item.type === 'reasoning' && item.text) {
      return {
        type: 'text',
        content: `_${item.text}_`,  // Italics for reasoning
        timestamp: new Date(),
      };
    }

    // Command execution - show command and output
    if (item.type === 'command_execution') {
      const status = item.status === 'completed' ? '✓' : item.status === 'failed' ? '✗' : '⏳';
      const output = item.aggregated_output ? `\n\`\`\`\n${item.aggregated_output.substring(0, 500)}${item.aggregated_output.length > 500 ? '...' : ''}\n\`\`\`` : '';
      return {
        type: 'text',
        content: `${status} \`${item.command}\`${output}`,
        timestamp: new Date(),
      };
    }

    // File change - show what files were modified
    if (item.type === 'file_change' && item.changes) {
      const changes = item.changes.map((c: { kind: string; path: string }) => `  ${c.kind}: ${c.path}`).join('\n');
      return {
        type: 'text',
        content: `📝 File changes:\n${changes}`,
        timestamp: new Date(),
      };
    }

    // Web search - show query
    if (item.type === 'web_search' && item.action) {
      if (item.action.query) {
        return {
          type: 'text',
          content: `🔍 Web search: ${item.action.query}`,
          timestamp: new Date(),
        };
      }
      return null;  // Skip non-query web actions
    }

    // Tool call - show what tool is being used
    if (item.type === 'tool_call') {
      return {
        type: 'tool_use',
        content: JSON.stringify(item),
        timestamp: new Date(),
      };
    }

    // Tool output - result from tool execution
    if (item.type === 'tool_output') {
      return {
        type: 'tool_result',
        content: JSON.stringify(item),
        timestamp: new Date(),
      };
    }
  }

  // Turn completed - signals end of response
  if (json.type === 'turn.completed') {
    return {
      type: 'complete',
      content: '',
      timestamp: new Date(),
    };
  }

  // Error handling
  if (json.type === 'error' || json.error) {
    return {
      type: 'error',
      content: json.error?.message || json.message || JSON.stringify(json),
      timestamp: new Date(),
    };
  }

  return null;
}
