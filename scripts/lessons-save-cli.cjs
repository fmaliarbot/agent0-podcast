#!/usr/bin/env node
/**
 * Lessons save CLI — the model runs this via Bash to record a lesson learned.
 * Called when the user corrects the agent or a non-obvious pattern is discovered.
 *
 * Usage: node scripts/lessons-save-cli.cjs "When investigating Redis issues, check ECS env vars not config files" --category Infrastructure
 * Env:   NATS_URL (default nats://localhost:4222)
 *        TIMEOUT_MS (default 8000)
 *
 * Output: single JSON line { saved, lesson, category } or { error }.
 */
const { connect } = require('nats');

const natsUrl = process.env.NATS_URL || 'nats://localhost:4222';
const timeoutMs = Number(process.env.TIMEOUT_MS) || 8000;

function out(obj) {
  console.log(JSON.stringify(obj));
}

function parseArgs(argv) {
  const args = { lesson: '', category: 'General' };
  const positional = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--category' && argv[i + 1]) {
      args.category = argv[++i];
    } else {
      positional.push(argv[i]);
    }
  }
  args.lesson = positional.join(' ').trim();
  return args;
}

async function main() {
  const args = parseArgs(process.argv);

  if (!args.lesson) {
    out({ error: 'Missing lesson. Usage: lessons-save "lesson text" [--category Category]' });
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
    const res = await nc.request(
      'agent0.memory.lesson-save',
      JSON.stringify({ lesson: args.lesson, category: args.category }),
      { timeout: timeoutMs }
    );
    const result = JSON.parse(res.data.toString());

    if (!result.success) {
      out({ error: result.error || 'save failed' });
      process.exitCode = 1;
      return;
    }

    out({ saved: true, lesson: args.lesson, category: args.category });
  } catch (err) {
    out({ error: err.message });
    process.exitCode = 1;
  } finally {
    await nc.close();
  }
}

main();
