/**
 * Ollama benchmark – run the same generate request N times and report standard metrics.
 * Uses the same prompt shape as query classification so results reflect real-world guard/classification.
 * Re-runnable for comparing infra (GPU vs CPU, instance types, etc.).
 *
 * Standard metric: tokens per second (tokens/s) from Ollama's eval_count and eval_duration.
 * For validation across hardware: same model + fixed prompt + temperature=0; optional numPredict
 * keeps output length comparable.
 */

export interface OllamaBenchmarkConfig {
  ollamaUrl: string;
  model: string;
  timeoutMs: number;
  /** Max output tokens per request. Use a fixed value (e.g. 64) for stricter hardware comparison. */
  numPredict?: number;
}

/** Per-run stats from Ollama response (eval_count, eval_duration in ns). */
export interface OllamaRunStats {
  wallMs: number;
  evalCount: number;
  evalDurationNs: number;
  tokensPerSecond: number;
}

export interface OllamaBenchmarkResult {
  runs: number;
  timingsMs: number[];
  tokensPerSecond: number[];
  minMs: number;
  maxMs: number;
  meanMs: number;
  medianMs: number;
  p95Ms: number;
  totalMs: number;
  meanTokensPerSecond: number;
  medianTokensPerSecond: number;
  p95TokensPerSecond: number;
  evalCounts: number[];
  error?: string;
}

const FIXED_QUERY = 'why is checkout slow for user test@example.com in prod';

/** Prompt shape matches ClassificationService.llmClassifyQuery so we measure the same workload. */
function buildClassificationStylePrompt(input: string): string {
  return `You are a query classifier for Fanatics Live/Collect engineering assistant.

PRODUCTS: live, collect. REPOS: live-api, live-web, live-os, etc.
SUPPORTED: code, code_change, logs, database, investigation, git.
Respond with ONLY valid JSON: {"supported":true,"type":"investigation","domain":"live","repo":"live-api","context":{"userEmail":"...","environment":"prod"}}

Now classify:
"""
${input}
"""

Respond with ONLY valid JSON:`;
}

/** Ollama /api/generate response with usage (durations in nanoseconds). */
interface OllamaGenerateResponse {
  response?: string;
  eval_count?: number;
  eval_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  total_duration?: number;
}

/**
 * Run a single Ollama /api/generate request (same shape as classification).
 * Returns wall-clock ms and tokens/s from Ollama's eval_count and eval_duration.
 */
async function runOne(
  config: OllamaBenchmarkConfig,
  prompt: string
): Promise<OllamaRunStats> {
  const numPredict = config.numPredict ?? 100;
  const start = Date.now();
  const response = await fetch(`${config.ollamaUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.model,
      prompt,
      stream: false,
      options: { temperature: 0, num_predict: numPredict },
    }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Ollama returned ${response.status}`);
  }
  const data = (await response.json()) as OllamaGenerateResponse;
  const wallMs = Date.now() - start;
  const evalCount = data.eval_count ?? 0;
  const evalDurationNs = data.eval_duration ?? 0;
  const tokensPerSecond =
    evalDurationNs > 0 ? (evalCount / (evalDurationNs / 1e9)) : 0;
  return { wallMs, evalCount, evalDurationNs, tokensPerSecond };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (index - lower) * (sorted[upper] - sorted[lower]);
}

/**
 * Run the same Ollama query `runs` times in sequence and return latency + tokens/s stats.
 */
export async function runOllamaBenchmark(
  config: OllamaBenchmarkConfig,
  runs: number = 10
): Promise<OllamaBenchmarkResult> {
  const prompt = buildClassificationStylePrompt(FIXED_QUERY);
  const timingsMs: number[] = [];
  const tokensPerSecond: number[] = [];
  const evalCounts: number[] = [];

  for (let i = 0; i < runs; i++) {
    try {
      const stats = await runOne(config, prompt);
      timingsMs.push(stats.wallMs);
      tokensPerSecond.push(stats.tokensPerSecond);
      evalCounts.push(stats.evalCount);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        runs: timingsMs.length,
        timingsMs: [...timingsMs],
        tokensPerSecond: [...tokensPerSecond],
        minMs: 0,
        maxMs: 0,
        meanMs: 0,
        medianMs: 0,
        p95Ms: 0,
        totalMs: 0,
        meanTokensPerSecond: 0,
        medianTokensPerSecond: 0,
        p95TokensPerSecond: 0,
        evalCounts: [...evalCounts],
        error: `Run ${i + 1}/${runs} failed: ${message}`,
      };
    }
  }

  const sortedMs = [...timingsMs].sort((a, b) => a - b);
  const sortedTps = [...tokensPerSecond].sort((a, b) => a - b);
  const sumMs = timingsMs.reduce((a, b) => a + b, 0);

  return {
    runs,
    timingsMs,
    tokensPerSecond,
    minMs: sortedMs[0] ?? 0,
    maxMs: sortedMs[sortedMs.length - 1] ?? 0,
    meanMs: sumMs / runs,
    medianMs: percentile(sortedMs, 50),
    p95Ms: percentile(sortedMs, 95),
    totalMs: sumMs,
    meanTokensPerSecond:
      tokensPerSecond.reduce((a, b) => a + b, 0) / runs,
    medianTokensPerSecond: percentile(sortedTps, 50),
    p95TokensPerSecond: percentile(sortedTps, 95),
    evalCounts,
  };
}

/**
 * Format benchmark result as a short Slack-friendly message.
 * Primary metric: tokens/s (standard LLM benchmark). Secondary: latency (ms).
 */
export function formatBenchmarkResult(
  result: OllamaBenchmarkResult,
  label?: string
): string {
  const title = label ? `*${label}*` : '*Ollama benchmark*';
  if (result.error) {
    return `${title}\n:warning: ${result.error}\n(Ran ${result.runs} successful before failure)`;
  }
  const meanTps = Math.round(result.meanTokensPerSecond);
  const medianTps = Math.round(result.medianTokensPerSecond);
  const p95Tps = Math.round(result.p95TokensPerSecond);
  const outTokens =
    result.evalCounts.length > 0
      ? ` (~${result.evalCounts[0]} output tokens/run)`
      : '';
  return [
    title,
    `Runs: ${result.runs} (fixed query: classification-style)${outTokens}`,
    `*Tokens/s:* mean ${meanTps} · median ${medianTps} · P95 ${p95Tps}`,
    `*Latency:* mean ${Math.round(result.meanMs)}ms · median ${Math.round(result.medianMs)}ms · P95 ${Math.round(result.p95Ms)}ms`,
    `Total: ${result.totalMs}ms`,
  ].join('\n');
}
