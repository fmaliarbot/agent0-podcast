#!/usr/bin/env npx ts-node
/**
 * Standalone Ollama benchmark – same query N times, print tokens/s and latency.
 * Re-runnable for comparing infra (GPU vs CPU, instance types). No Slack required.
 *
 * Usage:
 *   npm run ollama:benchmark [runs] [model]
 *   npm run ollama:benchmark 20
 *   npm run ollama:benchmark 20 llama3.2:1b
 *   npm run ollama:benchmark llama3.2:1b
 *   RUNS=20 MODEL=llama3.2:1b npm run ollama:benchmark
 *
 * Env: OLLAMA_URL (instance), MODEL or OLLAMA_GUARD_MODEL (model), RUNS, NUM_PREDICT (optional, for fixed output length).
 * Default runs: 10. Min 3, max 50.
 */

import 'dotenv/config';
import {
  runOllamaBenchmark,
  formatBenchmarkResult,
  type OllamaBenchmarkConfig,
} from '../src/guard/ollama-benchmark';

const arg1 = process.argv[2];
const arg2 = process.argv[3];

let runs = Math.min(50, Math.max(3, parseInt(process.env.RUNS || '', 10) || 10));
let model = process.env.MODEL || process.env.OLLAMA_GUARD_MODEL || 'llama3.2:3b';

if (arg2 !== undefined) {
  runs = Math.min(50, Math.max(3, parseInt(arg1, 10) || 10));
  model = arg2;
} else if (arg1 !== undefined) {
  if (/^\d+$/.test(arg1)) {
    runs = Math.min(50, Math.max(3, parseInt(arg1, 10) || 10));
  } else {
    model = arg1;
  }
}

const numPredict = process.env.NUM_PREDICT ? parseInt(process.env.NUM_PREDICT, 10) : undefined;

const config: OllamaBenchmarkConfig = {
  ollamaUrl: process.env.OLLAMA_URL || 'http://localhost:11434',
  model,
  timeoutMs: 60000,
  ...(numPredict != null && numPredict > 0 && { numPredict }),
};

async function main(): Promise<void> {
  const numInfo = config.numPredict ? `, num_predict=${config.numPredict}` : '';
  console.log(`Ollama benchmark: ${runs} runs, model=${config.model} @ ${config.ollamaUrl}${numInfo}\n`);
  const result = await runOllamaBenchmark(config, runs);
  console.log(formatBenchmarkResult(result, `Ollama benchmark (${config.model})`));
  if (result.error) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
