#!/usr/bin/env node
/**
 * Memory read-raw CLI — the model runs this to fetch the full Slack chat log
 * for a given raw_file path found in memory search results.
 *
 * Usage: node scripts/memory-read-raw-cli.cjs "slack/raw/incidents/incident-name.json"
 * Env:   NATS_URL (default nats://localhost:4222)
 *        TIMEOUT_MS (default 10000)
 *
 * Output: the raw file contents (JSON) or { error }.
 */
const { connect } = require('nats');

const rawPath = process.argv.slice(2).join(' ').trim();
const natsUrl = process.env.NATS_URL || 'nats://localhost:4222';
const timeoutMs = Number(process.env.TIMEOUT_MS) || 10000;

function out(obj) {
  console.log(JSON.stringify(obj));
}

async function main() {
  if (!rawPath) {
    out({ error: 'Missing path. Usage: memory-read-raw "slack/raw/incidents/incident-name.json"' });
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
    const payload = JSON.stringify({ path: rawPath });
    const res = await nc.request('agent0.memory.read-raw', payload, { timeout: timeoutMs });
    const data = JSON.parse(res.data.toString());
    if (data.error) {
      out({ error: data.error });
      process.exitCode = 1;
    } else {
      // Print file contents directly so the LLM can read them
      console.log(data.content);
    }
  } catch (err) {
    out({ error: err.message });
    process.exitCode = 1;
  } finally {
    await nc.close();
  }
}

main();
