#!/usr/bin/env bash
# Source secrets from secrets.local.ejson, then run the create-app script.
# Run from repo root: npm run slack:create-app
# Or load env yourself (direnv, etc.) and run: npx ts-node scripts/slack-create-app-from-bot2.ts

set -e
cd "$(dirname "$0")/.."

if [[ -f "secrets.local.ejson" ]]; then
  echo "Loading env from secrets.local.ejson..."
  decrypted=$(ejson decrypt secrets.local.ejson) || { echo "Error: ejson decrypt failed (check EJSON_KEYDIR / opt/ejson/keys)"; exit 1; }
  eval "$(echo "$decrypted" | jq -r '.environment | to_entries | .[] | "export \(.key)=\(.value | @sh)"')"
fi

exec npx ts-node scripts/slack-create-app-from-bot2.ts "$@"
