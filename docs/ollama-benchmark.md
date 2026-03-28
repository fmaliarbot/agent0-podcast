# Ollama benchmark

Re-runnable benchmark that runs the same Ollama request multiple times and reports **tokens per second (TPS)** and latency. Used to compare different hardware configurations (GPU vs CPU, instance types, etc.).

## Metrics

- **Tokens/s** – Primary metric. Output tokens generated per second of generation time (from Ollama’s `eval_count` and `eval_duration`). This is the standard LLM throughput metric and varies with hardware.
- **Latency** – Mean, median, and P95 wall-clock time per run (ms).
- **Output tokens/run** – From `eval_count`; our fixed query typically produces ~30–40 tokens per run.

The benchmark uses a **fixed classification-style prompt** (same shape as the guard’s query classification) so results reflect real-world guard/classification workload. Temperature is 0 for reproducibility.

## Running the benchmark

### From the CLI

```bash
# Default: 10 runs, default model (OLLAMA_GUARD_MODEL or llama3.2:3b)
npm run ollama:benchmark

# Custom run count (3–50)
npm run ollama:benchmark 20

# Specify model
npm run ollama:benchmark llama3.2:1b
npm run ollama:benchmark 20 llama3.2:1b

# Point at a different Ollama instance
OLLAMA_URL=http://my-ollama:11434 npm run ollama:benchmark

# Env overrides
RUNS=20 MODEL=llama3.2:1b npm run ollama:benchmark
```

**Environment variables**

| Variable | Purpose |
|----------|---------|
| `OLLAMA_URL` | Ollama API base URL (default `http://localhost:11434`) |
| `MODEL` or `OLLAMA_GUARD_MODEL` | Model name (default `llama3.2:3b`) |
| `RUNS` | Number of runs (default 10, clamped to 3–50) |
| `NUM_PREDICT` | Optional. Max output tokens per request; use a fixed value (e.g. 64) for stricter hardware comparison. |

### From Slack

Mention the bot with either phrase:

- **`benchmark local models`**
- **`ollama benchmark`**

Optional: add run count and/or model in the same message.

**Examples**

- `@Agent0 benchmark local models`
- `@Agent0 ollama benchmark 15`
- `@Agent0 benchmark local models llama3.2:1b`
- `@Agent0 benchmark local models 20 llama3.2:1b`

The bot uses the same `OLLAMA_URL` as the guard. It replies in the thread with the benchmark results. No daemon or relevance checks; only the bot and Ollama are required.

## Comparing hardware

- Run the same command (or Slack phrase) on different configs (e.g. GPU instance vs CPU instance). Compare **tokens/s** and **latency**.
- For apples-to-apples comparison, use a **fixed output length**: set `NUM_PREDICT=64` (or similar) so every run generates the same number of tokens. Example: `NUM_PREDICT=64 npm run ollama:benchmark 10`.

## Fixed query

The benchmark uses a single fixed user query so every run is identical:

- **Query:** `why is checkout slow for user test@example.com in prod`
- Wrapped in the same classification-style system prompt the guard uses (short instructions + “Now classify:” + query + “Respond with ONLY valid JSON”).

Implementation: `src/guard/ollama-benchmark.ts` (`FIXED_QUERY` and `buildClassificationStylePrompt`).
