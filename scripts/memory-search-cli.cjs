#!/usr/bin/env node
/**
 * Memory search CLI — the model runs this via Bash to search past incidents/investigations.
 * Sends one NATS request to agent0.memory.daemon-search and prints JSON to stdout.
 *
 * Usage: node scripts/memory-search-cli.cjs "your query"
 * Env:   NATS_URL (default nats://localhost:4222)
 *        TIMEOUT_MS (default 5000)
 *
 * Output: single JSON line { memoryContext, resultCount, durationMs } or { error }.
 */
const { connect } = require('nats');

const query = process.argv.slice(2).join(' ').trim();
const natsUrl = process.env.NATS_URL || 'nats://localhost:4222';
const timeoutMs = Number(process.env.TIMEOUT_MS) || 5000;

function out(obj) {
  console.log(JSON.stringify(obj));
}

async function main() {
  if (!query) {
    out({ error: 'Missing query. Usage: memory-search-cli "your query"' });
    process.exit(1);
  }

  let nc;
  try {
    nc = await connect({ servers: natsUrl });
  } catch (err) {
    out({ error: 'NATS connect failed: ' + err.message });
    process.exit(1);
  }

  try {
    const payload = JSON.stringify({ query });
    const res = await nc.request('agent0.memory.daemon-search', payload, { timeout: timeoutMs });
    const data = JSON.parse(res.data.toString());
    out({
      memoryContext: data.memoryContext ?? null,
      resultCount: data.resultCount ?? 0,
      durationMs: data.durationMs ?? 0,
    });
  } catch (err) {
    out({ error: err.message, memoryContext: null, resultCount: 0, durationMs: 0 });
    process.exitCode = 1;
  } finally {
    await nc.close();
  }
}

main();
