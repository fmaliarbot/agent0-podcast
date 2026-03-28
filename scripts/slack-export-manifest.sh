#!/usr/bin/env bash
# Export bot2 manifest to templates/slack-app-manifest.json. Run from repo root: npm run slack:export-manifest
# Requires SLACK_APP_CONFIG_TOKEN and SLACK_APP_TOKEN_BOT2 (or SLACK_APP_ID_BOT2); loads from secrets if present.

set -e
cd "$(dirname "$0")/.."

if [[ -f "secrets.local.ejson" ]]; then
  echo "Loading env from secrets.local.ejson..."
  decrypted=$(ejson decrypt secrets.local.ejson) || { echo "Error: ejson decrypt failed (check EJSON_KEYDIR / opt/ejson/keys)"; exit 1; }
  eval "$(echo "$decrypted" | jq -r '.environment | to_entries | .[] | "export \(.key)=\(.value | @sh)"')"
fi

exec npx ts-node scripts/slack-export-manifest.ts "$@"
