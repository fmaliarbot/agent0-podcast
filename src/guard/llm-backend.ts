/**
 * Guard LLM Backend
 *
 * Pluggable backend for guard LLM queries. Configurable via GUARD_LLM_PROVIDER env var.
 *
 * Providers:
 *   - "anthropic" (default) — Direct HTTP to Anthropic Messages API. Near-zero memory overhead.
 *   - "haiku"               — Spawns Claude CLI subprocess. ~250Mi per call, avoid in small containers.
 *   - "ollama"              — HTTP to local Ollama server. Near-zero memory overhead, requires Ollama running.
 */

import * as fs from 'fs';
import { runClaudeCLI } from '../daemon/claude-cli';

export interface GuardLLMBackend {
  generate(prompt: string, options: { maxTokens: number; timeoutMs: number }): Promise<string>;
  isAvailable(): Promise<boolean>;
  warmup(): Promise<boolean>;
  readonly provider: string;
}

export type WarmupError = 'not_running' | 'loading' | 'unknown' | null;

// ---------------------------------------------------------------------------
// Ollama Backend
// ---------------------------------------------------------------------------

export interface OllamaBackendConfig {
  ollamaUrl: string;
  model: string;
}

export class OllamaBackend implements GuardLLMBackend {
  readonly provider = 'ollama';
  private config: OllamaBackendConfig;
  private lastWarmupError: WarmupError = null;

  constructor(config: Partial<OllamaBackendConfig> = {}) {
    this.config = {
      ollamaUrl: config.ollamaUrl || process.env.OLLAMA_URL || 'http://localhost:11434',
      model: config.model || process.env.OLLAMA_GUARD_MODEL || 'llama3.2:3b',
    };
  }

  async generate(prompt: string, options: { maxTokens: number; timeoutMs: number }): Promise<string> {
    const response = await fetch(`${this.config.ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.config.model,
        prompt,
        stream: false,
        options: { temperature: 0, num_predict: options.maxTokens },
      }),
      signal: AbortSignal.timeout(options.timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`Ollama returned ${response.status}`);
    }

    const data = await response.json() as { response: string };
    return data.response;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const response = await fetch(`${this.config.ollamaUrl}/api/tags`, {
        method: 'GET',
        signal: AbortSignal.timeout(2000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async warmup(): Promise<boolean> {
    console.log('[OllamaBackend] Warming up model...');
    try {
      const response = await fetch(`${this.config.ollamaUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          prompt: 'Hello',
          stream: false,
        }),
        signal: AbortSignal.timeout(300000),
      });
      if (!response.ok) {
        throw new Error(`Ollama returned ${response.status}`);
      }
      console.log('[OllamaBackend] Warmup complete');
      this.lastWarmupError = null;
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const cause = (error as { cause?: Error })?.cause;
      const causeCode = (cause as { code?: string })?.code;

      if (causeCode === 'ECONNREFUSED' || errorMessage.includes('ECONNREFUSED')) {
        this.lastWarmupError = 'not_running';
        console.error('[OllamaBackend] Warmup failed: Ollama is not running');
      } else if (errorMessage.includes('timeout') || errorMessage.includes('aborted')) {
        this.lastWarmupError = 'loading';
        console.error('[OllamaBackend] Warmup failed: Still loading model');
      } else {
        this.lastWarmupError = 'unknown';
        console.error('[OllamaBackend] Warmup failed:', error);
      }
      return false;
    }
  }

  getWarmupError(): WarmupError {
    return this.lastWarmupError;
  }
}

// ---------------------------------------------------------------------------
// Haiku Backend (Claude CLI)
// ---------------------------------------------------------------------------

export interface HaikuBackendConfig {
  claudePath: string;
  model: string;
}

export class HaikuBackend implements GuardLLMBackend {
  readonly provider = 'haiku';
  private config: HaikuBackendConfig;

  constructor(config: Partial<HaikuBackendConfig> = {}) {
    this.config = {
      claudePath: config.claudePath || process.env.CLAUDE_PATH || '/usr/local/bin/claude',
      model: config.model || process.env.GUARD_HAIKU_MODEL || 'haiku',
    };
  }

  async generate(prompt: string, options: { maxTokens: number; timeoutMs: number }): Promise<string> {
    return runClaudeCLI({
      prompt,
      model: this.config.model,
      claudePath: this.config.claudePath,
      timeoutMs: options.timeoutMs,
    });
  }

  async isAvailable(): Promise<boolean> {
    try {
      return fs.existsSync(this.config.claudePath);
    } catch {
      return false;
    }
  }

  async warmup(): Promise<boolean> {
    console.log('[HaikuBackend] No warmup needed (remote model)');
    return true;
  }
}

// ---------------------------------------------------------------------------
// Anthropic HTTP Backend (direct API, no subprocess)
// ---------------------------------------------------------------------------

export interface AnthropicBackendConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
}

export class AnthropicBackend implements GuardLLMBackend {
  readonly provider = 'anthropic';
  private config: AnthropicBackendConfig;

  constructor(config: Partial<AnthropicBackendConfig> = {}) {
    this.config = {
      apiKey: config.apiKey || process.env.ANTHROPIC_API_KEY || '',
      model: config.model || process.env.GUARD_ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001',
      baseUrl: config.baseUrl || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
    };
  }

  async generate(prompt: string, options: { maxTokens: number; timeoutMs: number }): Promise<string> {
    const response = await fetch(`${this.config.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': this.config.apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: this.config.model,
        max_tokens: options.maxTokens,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(options.timeoutMs),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Anthropic API returned ${response.status}: ${body.substring(0, 200)}`);
    }

    const data = await response.json() as {
      content: Array<{ type: string; text: string }>;
    };

    const textBlocks = data.content.filter(b => b.type === 'text');
    return textBlocks.map(b => b.text).join('');
  }

  async isAvailable(): Promise<boolean> {
    return !!this.config.apiKey;
  }

  async warmup(): Promise<boolean> {
    if (!this.config.apiKey) {
      console.error('[AnthropicBackend] No ANTHROPIC_API_KEY set');
      return false;
    }
    console.log(`[AnthropicBackend] Ready (model: ${this.config.model})`);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

let sharedBackend: GuardLLMBackend | null = null;

export function createGuardBackend(config?: { provider?: string }): GuardLLMBackend {
  if (sharedBackend) return sharedBackend;

  const provider = config?.provider || process.env.GUARD_LLM_PROVIDER || 'anthropic';
  console.log(`[GuardLLMBackend] Creating backend: ${provider}`);

  if (provider === 'ollama') {
    sharedBackend = new OllamaBackend();
  } else if (provider === 'haiku') {
    sharedBackend = new HaikuBackend();
  } else {
    sharedBackend = new AnthropicBackend();
  }

  return sharedBackend;
}
