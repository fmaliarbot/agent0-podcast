#!/usr/bin/env node
/**
 * Memory synthesis CLI — triggers the nightly context refresh via NATS.
 * Returns a JSON result with diff summary for Slack posting.
 *
 * Usage: node scripts/memory-synthesis-cli.cjs [--force]
 * Env:   NATS_URL (default nats://localhost:4222)
 *        TIMEOUT_MS (default 120000)
 *
 * Output: single JSON line with { success, diff, tokensGenerated, sessionCount, slackSummaryCount, durationMs } or { error }.
 */
const { connect } = require('nats');

const force = process.argv.includes('--force');
const natsUrl = process.env.NATS_URL || 'nats://localhost:4222';
const timeoutMs = Number(process.env.TIMEOUT_MS) || 120000;

function out(obj) {
  console.log(JSON.stringify(obj));
}

async function main() {
  let nc;
  try {
    nc = await connect({ servers: natsUrl });
  } catch (err) {
    out({ error: 'NATS connect failed: ' + err.message });
    process.exit(1);
  }

  try {
    const payload = JSON.stringify({ force });
    const res = await nc.request('agent0.memory.synthesis', payload, { timeout: timeoutMs });
    const data = JSON.parse(res.data.toString());
    out(data);
    if (!data.success) process.exitCode = 1;
  } catch (err) {
    out({ error: err.message, success: false });
    process.exitCode = 1;
  } finally {
    await nc.close();
  }
}

main();
