#!/usr/bin/env npx ts-node
/**
 * Create a new Slack app from the committed manifest template and optionally open install URL and merge tokens.
 *
 * Two-step flow:
 *   1. Export manifest once (needs bot2): npm run slack:export-manifest  → writes templates/slack-app-manifest.json (commit it)
 *   2. Create app from template:         npm run slack:create-app       → needs only SLACK_APP_CONFIG_TOKEN, reads template
 *
 * Prerequisites for create-app:
 *   - templates/slack-app-manifest.json (from step 1; commit it)
 *   - App Configuration Token: https://api.slack.com/apps → Your App Configuration Tokens → Generate
 *
 * Usage:
 *   # Create app from template (name from env, default agent0-dev)
 *   SLACK_APP_CONFIG_TOKEN=xoxe-... npx ts-node scripts/slack-create-app-from-bot2.ts
 *
 *   # Create app, then interactive 3-step flow: OAuth → General (signing secret) → App-level token
 *   NEW_APP_NAME=agent0-dev BOT_SUFFIX=DEV OPEN_BROWSER=1 npm run slack:create-app
 *
 *   # Merge tokens into secrets (after collecting them):
 *   MERGE_SECRETS=1 BOT_SUFFIX=DEV SLACK_BOT_TOKEN_DEV=xoxb-... SLACK_SIGNING_SECRET_DEV=... SLACK_APP_TOKEN_DEV=xapp-1-... \
 *   npx ts-node scripts/slack-create-app-from-bot2.ts
 *
 * Env:
 *   NEW_APP_NAME     - App display name (default: agent0-<suffix>; e.g. agent0-staging)
 *   BOT_SUFFIX      - Distinct identifier for env keys, e.g. your name MIKE → SLACK_BOT_TOKEN_MIKE (default: DEV)
 *   OPEN_BROWSER     - 1 to open OAuth then General (signing secret + app-level token) step-by-step
 *   MERGE_SECRETS    - 1 to merge SLACK_BOT_TOKEN_<SUFFIX>, SLACK_SIGNING_SECRET_<SUFFIX>, SLACK_APP_TOKEN_<SUFFIX> into secrets.local.ejson (requires ejson key)
 *
 * Token locations (after creating the app):
 *   Bot User OAuth Token: api.slack.com/apps/<APP_ID>/oauth (after Install to Workspace)
 *   Signing Secret:       api.slack.com/apps/<APP_ID>/general (Basic Information)
 *   App-Level Token:      same General page → App-Level Tokens → Generate Token and Scopes
 */

import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { execSync } from 'child_process';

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

const MANIFEST_TEMPLATE_PATH =
  process.env.SLACK_MANIFEST_TEMPLATE_PATH || 'templates/slack-app-manifest.json';
// When interactive (TTY), open browser by default unless explicitly disabled
const OPEN_BROWSER =
  process.env.OPEN_BROWSER === undefined
    ? isInteractive
    : process.env.OPEN_BROWSER === '1';
const MERGE_SECRETS = process.env.MERGE_SECRETS === '1';

const SECRETS_FILE = 'secrets.local.ejson';
const ENV_FILE = '.env';

const CONFIG_TOKEN_INSTRUCTIONS = `
Slack App Configuration Token (temporary, ~12h):
1. Open https://api.slack.com/apps (main apps list, not inside a single app)
2. Scroll down past the app cards to "Your App Configuration Tokens"
3. Click "Generate Token"
4. Paste the ACCESS TOKEN (starts with xoxe.xoxp-), not the refresh token (xoxe-).
   If you paste the refresh token you'll get "not_allowed_token_type" from the API.
`;

/** If token looks like refresh (xoxe- without .xoxp), exchange for access token via tooling.tokens.rotate */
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

function openBrowser(url: string): void {
  try {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- url is from Slack API app_id, opener is fixed per platform
    execSync(`${opener} "${url}"`, { stdio: 'ignore' });
  } catch {
    console.warn('Could not open browser. Open manually:', url);
  }
}

/** Escape a value for .env: quote if it contains space, #, newline, or " */
function envValue(value: string): string {
  if (/[\s#"\\]/.test(value)) return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return value;
}

/** Append KEY=value lines to .env (creates file if missing) */
function appendToEnv(
  entries: Record<string, string>,
  envPath: string,
  suffixLabel: string,
): void {
  const absPath = path.isAbsolute(envPath) ? envPath : path.join(process.cwd(), envPath);
  const lines = Object.entries(entries).map(([k, v]) => `${k}=${envValue(v)}`);
  const block = '\n# Slack app ' + suffixLabel + ' (added by slack-create-app)\n' + lines.join('\n') + '\n';
  fs.appendFileSync(absPath, block, 'utf8');
  console.log('Appended to', absPath, ':', Object.keys(entries).join(', '));
}

/**
 * Merge new Slack keys into secrets.local.ejson: decrypt, add keys to environment, encrypt, overwrite.
 * Requires ejson key in EJSON_KEYDIR or /opt/ejson/keys.
 */
function mergeIntoSecrets(keys: Record<string, string>, secretsPath: string): void {
  const absPath = path.isAbsolute(secretsPath) ? secretsPath : path.join(process.cwd(), secretsPath);
  if (!fs.existsSync(absPath)) {
    console.error('Secrets file not found:', absPath);
    process.exit(1);
  }
  const keydir = process.env.EJSON_KEYDIR || '/opt/ejson/keys';
  const tempPath = path.join(process.env.TMPDIR || '/tmp', `slack-secrets-merge-${Date.now()}.json`);
  let decrypted: string;
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- keydir from env/default, absPath is repo-relative path (secrets.local.ejson)
    decrypted = execSync(`ejson decrypt --keydir=${keydir} "${absPath}"`, { encoding: 'utf8' });
  } catch (e) {
    console.error('ejson decrypt failed (is EJSON_KEYDIR set and key present?):', (e as Error).message);
    process.exit(1);
  }
  const data = JSON.parse(decrypted) as { _public_key?: string; environment?: Record<string, string> };
  if (!data.environment) data.environment = {};
  for (const [k, v] of Object.entries(keys)) data.environment[k] = v;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
  try {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- keydir from env/default, tempPath is our own temp file path
    execSync(`ejson encrypt --keydir=${keydir} "${tempPath}"`, { stdio: 'pipe' });
    const encrypted = fs.readFileSync(tempPath, 'utf8');
    fs.writeFileSync(absPath, encrypted, 'utf8');
    console.log('Merged', Object.keys(keys).join(', '), 'into', absPath);
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      /* ignore */
    }
  }
}

async function main() {
  // Resolve suffix and app name: from env, or prompt when interactive (e.g. your name as distinct identifier)
  let botSuffix = process.env.BOT_SUFFIX || 'DEV';
  let newAppName = process.env.NEW_APP_NAME || `agent0-${botSuffix.toLowerCase()}`;
  if (isInteractive && !MERGE_SECRETS) {
    const suf = await question(
      'Distinct identifier for env keys (e.g. your name: MIKE) [default: DEV]: ',
    );
    if (suf.trim()) botSuffix = suf.trim().toUpperCase().replace(/\s/g, '');
    const defaultName = `agent0-${botSuffix.toLowerCase()}`;
    const name = await question(`App display name in Slack [default: ${defaultName}]: `);
    newAppName = name.trim() || defaultName;
  }

  // Merge-only mode: add SLACK_*_<SUFFIX> to secrets.local.ejson (no config token needed)
  if (MERGE_SECRETS) {
    const botKey = `SLACK_BOT_TOKEN_${botSuffix}`;
    const signingKey = `SLACK_SIGNING_SECRET_${botSuffix}`;
    const appKey = `SLACK_APP_TOKEN_${botSuffix}`;
    const bot = process.env[botKey];
    const signing = process.env[signingKey];
    const app = process.env[appKey];
    if (bot && signing && app) {
      mergeIntoSecrets(
        { [botKey]: bot, [signingKey]: signing, [appKey]: app },
        SECRETS_FILE,
      );
      return;
    }
    console.error('MERGE_SECRETS=1 but one or more of', botKey, signingKey, appKey, 'is unset.');
    console.error('Example: MERGE_SECRETS=1 BOT_SUFFIX=DEV', botKey + '=xoxb-...', signingKey + '=...', appKey + '=xapp-1-...', 'npm run slack:create-app');
    process.exit(1);
  }

  let configToken = process.env.SLACK_APP_CONFIG_TOKEN;
  if (!configToken && isInteractive) {
    console.log(CONFIG_TOKEN_INSTRUCTIONS);
    configToken = await question('Paste App Configuration Token (xoxe.xoxp-...): ');
  }
  if (!configToken) {
    console.error('Missing SLACK_APP_CONFIG_TOKEN.');
    console.error('Set env or run interactively to be prompted.');
    console.error(CONFIG_TOKEN_INSTRUCTIONS);
    process.exit(1);
  }
  configToken = await ensureConfigAccessToken(configToken);

  const templateAbs = path.isAbsolute(MANIFEST_TEMPLATE_PATH)
    ? MANIFEST_TEMPLATE_PATH
    : path.join(process.cwd(), MANIFEST_TEMPLATE_PATH);
  if (!fs.existsSync(templateAbs)) {
    console.error('Manifest template not found:', MANIFEST_TEMPLATE_PATH);
    console.error('Run first: npm run slack:export-manifest');
    console.error('That writes templates/slack-app-manifest.json from bot2; commit it, then run create-app.');
    process.exit(1);
  }

  console.log('Reading manifest from', MANIFEST_TEMPLATE_PATH);
  let manifest: Record<string, unknown>;
  try {
    const raw = fs.readFileSync(templateAbs, 'utf8');
    manifest = JSON.parse(raw) as Record<string, unknown>;
  } catch (e) {
    console.error('Could not parse manifest template:', (e as Error).message);
    process.exit(1);
  }

  // Capture source names before overwriting; Slack uses bot display name for "mention @X" in app_mentions:read
  const sourceAppName =
    manifest.display_information && typeof manifest.display_information === 'object'
      ? (manifest.display_information as Record<string, string>).name
      : '';
  const features = manifest.features as Record<string, unknown> | undefined;
  const botUser = features?.bot_user as Record<string, string> | undefined;
  const sourceBotName =
    botUser && typeof botUser.display_name === 'string' ? botUser.display_name : '';

  if (!manifest.display_information || typeof manifest.display_information !== 'object') {
    manifest.display_information = { name: newAppName };
  } else {
    (manifest.display_information as Record<string, string>).name = newAppName;
  }
  if (features && botUser && typeof botUser === 'object') {
    botUser.display_name = newAppName;
  }

  const settings = manifest.settings as Record<string, unknown> | undefined;
  const eventSubs = settings?.event_subscriptions as Record<string, unknown> | undefined;
  if (eventSubs && !eventSubs.metadata_subscriptions) {
    eventSubs.metadata_subscriptions = [{ app_id: '*', event_type: 'message_metadata_posted' }];
  }

  let newManifestStr = JSON.stringify(manifest);
  // Replace any remaining source app/bot name in manifest (e.g. scope description "mention @MrRobotoFL")
  for (const oldName of [sourceAppName, sourceBotName]) {
    if (oldName && oldName !== newAppName) {
      newManifestStr = newManifestStr.split(oldName).join(newAppName);
    }
  }

  console.log('Validating manifest...');
  const validateRes = await fetch('https://slack.com/api/apps.manifest.validate', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${configToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ manifest: newManifestStr }),
  });
  const validateData = (await validateRes.json()) as { ok: boolean; error?: string; errors?: unknown };
  if (!validateData.ok) {
    console.error('Validation failed:', validateData.error);
    if (validateData.errors) console.error('Errors:', JSON.stringify(validateData.errors, null, 2));
    process.exit(1);
  }
  console.log('Manifest valid.');

  console.log(`Creating new app "${newAppName}"...`);
  const createRes = await fetch('https://slack.com/api/apps.manifest.create', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${configToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ manifest: newManifestStr }),
  });
  const createData = (await createRes.json()) as {
    ok: boolean;
    error?: string;
    errors?: unknown;
    app_id?: string;
  };
  if (!createData.ok) {
    console.error('Create failed:', createData.error);
    if (createData.errors) console.error('Errors:', JSON.stringify(createData.errors, null, 2));
    process.exit(1);
  }

  const newAppId = createData.app_id;
  const appUrl = `https://api.slack.com/apps/${newAppId}`;
  const oauthUrl = `https://api.slack.com/apps/${newAppId}/oauth`;
  const generalUrl = `https://api.slack.com/apps/${newAppId}/general`;

  console.log('');
  console.log('Created app:', newAppName);
  console.log('App ID:', newAppId);
  console.log('App:', appUrl);
  console.log('');
  console.log('Note: The manifest was cloned from bot2; any scope text (e.g. app_mentions:read) was updated');
  console.log('to use this app\'s name ("' + newAppName + '") instead of the source app.');
  console.log('');

  const botKey = `SLACK_BOT_TOKEN_${botSuffix}`;
  const signingKey = `SLACK_SIGNING_SECRET_${botSuffix}`;
  const appKey = `SLACK_APP_TOKEN_${botSuffix}`;
  let bot = process.env[botKey];
  let signing = process.env[signingKey];
  let app = process.env[appKey];

  if (isInteractive) {
    // Step 1: OAuth — install app and get Bot User OAuth Token
    if (!bot) {
      if (OPEN_BROWSER) {
        console.log('Step 1/3: Opening OAuth & Permissions (Install to Workspace)...');
        openBrowser(oauthUrl);
      } else {
        console.log('Step 1/3: Open OAuth & Permissions:', oauthUrl);
      }
      console.log('Install the app to your workspace, then copy the "Bot User OAuth Token" (xoxb-...).');
      bot = await question('Paste Bot User OAuth Token (xoxb-...): ');
    }

    // Step 2: General — Signing Secret
    if (!signing) {
      if (OPEN_BROWSER) {
        console.log('\nStep 2/3: Opening Basic Information (General) for Signing Secret...');
        openBrowser(generalUrl);
      } else {
        console.log('\nStep 2/3: Open Basic Information:', generalUrl);
      }
      console.log('Copy the "Signing Secret" (click "Show" if needed).');
      signing = await question('Paste Signing Secret: ');
    }

    // Step 3: App-Level Token (same General page — App-Level Tokens section; no second browser open)
    if (!app) {
      console.log('\nStep 3/3: On the Basic Information page (same tab), scroll to "App-Level Tokens".');
      if (!OPEN_BROWSER) console.log('URL:', generalUrl);
      console.log('Click "Generate Token and Scopes". The app was cloned from bot2, so allowed scopes');
      console.log('(e.g. connections:write for Socket Mode) are already configured — just add a token name,');
      console.log('confirm/generate, then copy the token (xapp-1-...).');
      app = await question('Paste App-Level Token (xapp-1-...): ');
    }

    if (bot && signing && app) {
      const envPath = path.join(process.cwd(), ENV_FILE);
      appendToEnv({ [botKey]: bot, [signingKey]: signing, [appKey]: app }, envPath, botSuffix);
      console.log('');
      console.log('To invite the bot to a channel: in Slack, open the channel and type:');
      console.log('  /invite @' + newAppName);
      console.log('Or: click the channel name → Integrations → Add apps → find "' + newAppName + '".');
    } else {
      console.warn('One or more values were empty; not appending to .env.');
    }
  } else if (OPEN_BROWSER) {
    console.log('Opening OAuth & Permissions in browser...');
    openBrowser(oauthUrl);
  }

  if (MERGE_SECRETS && bot && signing && app) {
    mergeIntoSecrets(
      { [botKey]: bot!, [signingKey]: signing!, [appKey]: app! },
      SECRETS_FILE,
    );
  } else if (MERGE_SECRETS) {
    console.warn('MERGE_SECRETS=1 but missing values. Run interactively or set env and re-run.');
  }

  if (!bot || !signing || !app) {
    console.log('');
    console.log('Next steps:');
    console.log('1. Install to workspace:', oauthUrl);
    console.log('2. Signing Secret: Basic Information (General):', generalUrl);
    console.log('3. App-Level Token: same page, scroll to "App-Level Tokens" → Generate Token and Scopes');
    console.log(`4. Add to .env or secrets as ${botKey}, ${signingKey}, ${appKey}`);
  } else {
    console.log('');
    console.log('To invite the bot to a channel: in Slack, open the channel and type:');
    console.log('  /invite @' + newAppName);
    console.log('Or: channel name → Integrations → Add apps → select "' + newAppName + '".');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
