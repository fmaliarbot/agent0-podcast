#!/usr/bin/env node
/**
 * Manual test: NATS request to agent0.memory.daemon-search (same as daemon does).
 * Usage:
 *   NATS_URL=nats://localhost:4222 node scripts/test-memory-daemon-search.cjs [query]
 * From cluster (daemon pod): NATS_URL=nats://localhost:4222 node scripts/test-memory-daemon-search.cjs
 * From cluster (other pod):  NATS_URL=nats://agent0-nats:4222 node scripts/test-memory-daemon-search.cjs
 */
const { connect } = require('nats');

const query = process.argv[2] || 'checkout slow';
const natsUrl = process.env.NATS_URL || 'nats://localhost:4222';
const timeoutMs = Number(process.env.TIMEOUT_MS) || 10000;

async function main() {
  console.log('Connecting to', natsUrl, '...');
  const nc = await connect({ servers: natsUrl });
  console.log('Connected. Sending request to agent0.memory.daemon-search', { query, timeoutMs });
  try {
    const payload = JSON.stringify({ query });
    const res = await nc.request('agent0.memory.daemon-search', payload, { timeout: timeoutMs });
    const data = JSON.parse(res.data.toString());
    console.log('OK:', {
      resultCount: data.resultCount,
      durationMs: data.durationMs,
      hasMemoryContext: !!data.memoryContext,
      memoryContextLength: data.memoryContext?.length ?? 0,
    });
    if (data.memoryContext) {
      console.log('--- memoryContext (first 500 chars) ---\n', data.memoryContext.slice(0, 500));
    }
  } catch (err) {
    console.error('Error:', err.message);
    console.error('Code:', err.code);
    if (err.code === '503') {
      console.error('(503 = No responders - memory service not subscribed or not replying in time)');
    }
  } finally {
    await nc.close();
  }
}

main();
