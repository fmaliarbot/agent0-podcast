#!/usr/bin/env npx ts-node
/**
 * Export the bot2 Slack app manifest to a template file. Commit this file so
 * slack-create-app-from-bot2.ts can create new apps from the template without
 * needing bot2 tokens at create time.
 *
 * Prerequisites:
 * 1. App Configuration Token: https://api.slack.com/apps → Your App Configuration Tokens → Generate
 * 2. Bot2: set SLACK_APP_ID_BOT2 or SLACK_APP_TOKEN_BOT2 (script derives App ID from token)
 *
 * Usage:
 *   SLACK_APP_CONFIG_TOKEN=xoxe-... SLACK_APP_TOKEN_BOT2=xapp-1-... npx ts-node scripts/slack-export-manifest.ts
 *   npm run slack:export-manifest   # after loading secrets (e.g. from secrets.local.ejson)
 *
 * Writes: templates/slack-app-manifest.json (commit this file).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';

const isInteractive = process.stdin.isTTY === true;

function question(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve((answer || '').trim());
    });
  });
}

const SLACK_APP_ID_BOT2 = process.env.SLACK_APP_ID_BOT2;
const SLACK_APP_TOKEN_BOT2 = process.env.SLACK_APP_TOKEN_BOT2;
const OUT_PATH = process.env.SLACK_MANIFEST_TEMPLATE_PATH || 'templates/slack-app-manifest.json';

const CONFIG_TOKEN_INSTRUCTIONS = `
Slack App Configuration Token (temporary, ~12h):
1. Open https://api.slack.com/apps (main apps list, not inside a single app)
2. Scroll down to "Your App Configuration Tokens" → Generate Token
3. Paste the ACCESS TOKEN (xoxe.xoxp-...), not the refresh token.
`;

function appIdFromAppToken(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const parts = token.split('-');
  if (parts.length >= 3 && parts[0] === 'xapp' && /^A[A-Z0-9]+$/.test(parts[2])) return parts[2];
  return undefined;
}

async function ensureConfigAccessToken(pasted: string): Promise<string> {
  if (pasted.includes('.xoxp')) return pasted;
  console.log('Token looks like a refresh token; exchanging for access token...');
  const res = await fetch('https://slack.com/api/tooling.tokens.rotate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: pasted }),
  });
  const data = (await res.json()) as { ok: boolean; error?: string; token?: string };
  if (!data.ok || !data.token) {
    console.error('Rotate failed:', data.error || 'no token in response');
    process.exit(1);
  }
  return data.token;
}

async function main() {
  let configToken = process.env.SLACK_APP_CONFIG_TOKEN;
  if (!configToken && isInteractive) {
    console.log(CONFIG_TOKEN_INSTRUCTIONS);
    configToken = await question('Paste App Configuration Token (xoxe.xoxp-...): ');
  }
  if (!configToken) {
    console.error('Missing SLACK_APP_CONFIG_TOKEN.');
    console.error(CONFIG_TOKEN_INSTRUCTIONS);
    process.exit(1);
  }
  configToken = await ensureConfigAccessToken(configToken);

  const appId = SLACK_APP_ID_BOT2 || appIdFromAppToken(SLACK_APP_TOKEN_BOT2);
  if (!appId) {
    console.error('Missing SLACK_APP_ID_BOT2 or SLACK_APP_TOKEN_BOT2.');
    console.error('Load secrets, e.g. eval "$(ejson decrypt secrets.local.ejson | jq -r \'.environment | to_entries | .[] | "export \\(.key)=\\(.value | @sh)"\')"');
    process.exit(1);
  }

  console.log('Exporting bot2 app manifest...');
  const exportRes = await fetch('https://slack.com/api/apps.manifest.export', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${configToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ app_id: appId }),
  });
  const exportData = (await exportRes.json()) as {
    ok: boolean;
    error?: string;
    errors?: unknown;
    manifest?: string | object;
  };
  if (!exportData.ok) {
    console.error('Export failed:', exportData.error, exportData.errors || '');
    process.exit(1);
  }

  const manifestStr =
    typeof exportData.manifest === 'string'
      ? exportData.manifest
      : JSON.stringify(exportData.manifest, null, 2);

  const outDir = path.dirname(OUT_PATH);
  const outAbs = path.isAbsolute(OUT_PATH) ? OUT_PATH : path.join(process.cwd(), OUT_PATH);
  const outDirAbs = path.dirname(outAbs);
  if (!fs.existsSync(outDirAbs)) {
    fs.mkdirSync(outDirAbs, { recursive: true });
  }
  fs.writeFileSync(outAbs, manifestStr + '\n', 'utf8');
  console.log('Wrote', OUT_PATH);
  console.log('Commit this file; then create-app will use it: npm run slack:create-app');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
