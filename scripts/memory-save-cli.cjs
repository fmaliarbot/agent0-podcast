#!/usr/bin/env node
/**
 * Memory save CLI — the model runs this via Bash to save a directive or preference.
 * Classifies the text, then persists it via NATS.
 *
 * Usage: node scripts/memory-save-cli.cjs "always use UTC timestamps" --user-id U06S78U544F --user-name michael.leung
 * Env:   NATS_URL (default nats://localhost:4222)
 *        TIMEOUT_MS (default 8000)
 *
 * Output: single JSON line { saved, target, section, type } or { error }.
 */
const { connect } = require('nats');

const natsUrl = process.env.NATS_URL || 'nats://localhost:4222';
const timeoutMs = Number(process.env.TIMEOUT_MS) || 8000;

function out(obj) {
  console.log(JSON.stringify(obj));
}

function parseArgs(argv) {
  const args = { text: '', userId: '', userName: '' };
  const positional = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--user-id' && argv[i + 1]) {
      args.userId = argv[++i];
    } else if (argv[i] === '--user-name' && argv[i + 1]) {
      args.userName = argv[++i];
    } else if (argv[i] === '--forget') {
      args.forget = true;
    } else {
      positional.push(argv[i]);
    }
  }
  args.text = positional.join(' ').trim();
  return args;
}

async function main() {
  const args = parseArgs(process.argv);

  if (!args.text) {
    out({ error: 'Missing text. Usage: memory-save "text to remember" --user-id SLACK_ID --user-name NAME' });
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
    // Step 1: Classify
    const classifyRes = await nc.request(
      'agent0.memory.classify',
      JSON.stringify({ text: args.text }),
      { timeout: timeoutMs }
    );
    const classification = JSON.parse(classifyRes.data.toString());

    if (classification.needsClarification) {
      out({ error: 'ambiguous — could not determine if this is a directive, preference, or fact', classification });
      process.exitCode = 1;
      return;
    }

    const memType = classification.type; // 'directive' | 'user_preference' | 'fact'
    const section = classification.section || 'General';

    // Step 2: Determine target and save
    const action = args.forget ? 'remove' : 'append';
    let target, slackUserId;

    if (memType === 'user_preference') {
      if (!args.userId) {
        out({ error: 'user_preference requires --user-id flag' });
        process.exitCode = 1;
        return;
      }
      target = 'user';
      slackUserId = args.userId;
    } else {
      target = 'global';
    }

    const syncPayload = {
      action,
      entry: args.text,
      section,
      user: args.userName || args.userId || 'unknown',
      target,
      ...(slackUserId && { slackUserId }),
    };

    const syncRes = await nc.request(
      'agent0.memory.sync-directives',
      JSON.stringify(syncPayload),
      { timeout: timeoutMs }
    );
    const syncResult = JSON.parse(syncRes.data.toString());

    if (!syncResult.success) {
      out({ error: syncResult.error || 'sync failed', type: memType });
      process.exitCode = 1;
      return;
    }

    out({
      saved: true,
      action,
      type: memType,
      target,
      section,
      entry: args.text,
    });
  } catch (err) {
    out({ error: err.message });
    process.exitCode = 1;
  } finally {
    await nc.close();
  }
}

main();
