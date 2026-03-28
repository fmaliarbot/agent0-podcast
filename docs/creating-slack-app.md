# Creating a New Slack App (Agent0 Bot)

Create a new Slack app with the same permissions as the template (e.g. agent0-dev, agent0-staging) and add its credentials to `.env`.

## Create a new app

```bash
npm run slack:create-app
```

1. **App Configuration Token**: When prompted, paste your token. Get it from [api.slack.com/apps](https://api.slack.com/apps) → scroll below the app list to **Your App Configuration Tokens** → **Generate Token**. Use the **access token** (starts with `xoxe.xoxp-`), not the refresh token (`xoxe-`).
2. The script creates the app and opens **OAuth & Permissions** in your browser. Click **Install to Workspace** and approve.
3. When the script asks, paste:
   - **Bot User OAuth Token** (xoxb-...)
   - **Signing Secret** (Basic Information → App Credentials)
   - **App-Level Token** (Basic Information → App-Level Tokens → Generate; scope `connections:write` for Socket Mode)

The script appends these to `.env` (e.g. `SLACK_BOT_TOKEN_DEV`, `SLACK_SIGNING_SECRET_DEV`, `SLACK_APP_TOKEN_DEV` when `BOT_SUFFIX=DEV`).

**Custom name/suffix:** `BOT_SUFFIX=STAGING npm run slack:create-app` → app name **agent0-staging**, keys `SLACK_BOT_TOKEN_STAGING`, etc.

---

## Updating the manifest template

The create-app script uses `templates/slack-app-manifest.json`. That file is already committed with the current bot2 permissions. You only need to refresh it when you change bot2’s scopes or want to pull the latest permissions from Slack:

```bash
npm run slack:export-manifest
```

When prompted, paste your App Configuration Token. The script exports bot2’s app config to `templates/slack-app-manifest.json`. Commit that file so future `npm run slack:create-app` runs use the updated permissions.

---

## Optional: merge into secrets.local.ejson

To store the new bot’s tokens in ejson instead of (or in addition to) `.env`:

```bash
MERGE_SECRETS=1 BOT_SUFFIX=DEV \
SLACK_BOT_TOKEN_DEV=xoxb-... SLACK_SIGNING_SECRET_DEV=... SLACK_APP_TOKEN_DEV=xapp-1-... \
npm run slack:create-app
```

That run only merges into `secrets.local.ejson`; it does not create another app.

---

## Reference

| Env var | Purpose |
|--------|---------|
| `NEW_APP_NAME` | Display name (default: `agent0-<suffix>`) |
| `BOT_SUFFIX` | Suffix for env keys, e.g. `DEV` → `SLACK_BOT_TOKEN_DEV` (default: `DEV`) |
| `OPEN_BROWSER` | `1` = open OAuth page; when interactive, opens by default |
| `MERGE_SECRETS` | `1` = merge the three tokens into `secrets.local.ejson` |
| `SLACK_APP_CONFIG_TOKEN` | App Configuration Token (or paste when prompted) |

**Token locations in Slack:** OAuth page `https://api.slack.com/apps/<APP_ID>/oauth` → Install to Workspace (Bot Token). **Basic Information** → App Credentials (Signing Secret), App-Level Tokens (Socket Mode token).
