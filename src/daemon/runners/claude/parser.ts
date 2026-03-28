/**
 * Claude CLI Output Parser
 *
 * Parses stream-json output format from Claude CLI.
 */

import { RunnerChunk } from '../types';

/**
 * Parse stream-json output from Claude CLI
 */
export function parseStreamJson(json: any): RunnerChunk | null {
  // Capture Claude CLI session_id from init message for --resume capability
  if (json.type === 'system' && json.subtype === 'init' && json.session_id) {
    return {
      type: 'status',
      content: json.session_id,
      timestamp: new Date(),
    };
  }

  // Claude CLI stream-json format: {"type":"assistant","message":{"content":[{"type":"text","text":"..."}]}}
  if (json.type === 'assistant' && json.message?.content) {
    const textContent = json.message.content.find((c: any) => c.type === 'text');
    if (textContent?.text) {
      return {
        type: 'text',
        content: textContent.text,
        timestamp: new Date(),
      };
    }
  }

  // Claude CLI result message
  if (json.type === 'result') {
    return {
      type: 'complete',
      content: json.result || '',
      timestamp: new Date(),
    };
  }

  // Anthropic API format (kept for compatibility)
  if (json.type === 'content_block_delta') {
    return {
      type: 'text',
      content: json.delta?.text || '',
      timestamp: new Date(),
    };
  }

  if (json.type === 'message_stop') {
    return {
      type: 'complete',
      content: '',
      timestamp: new Date(),
    };
  }

  if (json.type === 'tool_use') {
    return {
      type: 'tool_use',
      content: JSON.stringify(json),
      timestamp: new Date(),
    };
  }

  if (json.type === 'tool_result') {
    return {
      type: 'tool_result',
      content: JSON.stringify(json),
      timestamp: new Date(),
    };
  }

  // Generic text content (avoid objects)
  if (typeof json.content === 'string') {
    return {
      type: 'text',
      content: json.content,
      timestamp: new Date(),
    };
  }
  if (typeof json.text === 'string') {
    return {
      type: 'text',
      content: json.text,
      timestamp: new Date(),
    };
  }

  return null;
}
