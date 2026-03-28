#!/bin/bash
#
# Generate a GitHub App Installation Token from App credentials.
#
# This replaces static GITHUB_TOKEN (PAT) usage with short-lived tokens
# generated from a GitHub App's private key.
#
# Required environment variables:
#   GITHUB_APP_ID              - The GitHub App's numeric ID
#   GITHUB_APP_PRIVATE_KEY     - The App's RSA private key (base64-encoded PEM)
#   GITHUB_APP_INSTALLATION_ID - The installation ID for the target org
#
# Output:
#   Prints the installation access token to stdout.
#   When sourced with --export, sets GITHUB_TOKEN in the calling shell.
#
# Usage:
#   # Get token as output
#   TOKEN=$(./scripts/generate-github-token.sh)
#
#   # Source to export GITHUB_TOKEN
#   source ./scripts/generate-github-token.sh --export
#
# Ref: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app

set -euo pipefail

# ---------------------------------------------------------------------------
# Validate inputs
# ---------------------------------------------------------------------------

if [ -z "${GITHUB_APP_ID:-}" ]; then
    echo "Error: GITHUB_APP_ID is not set" >&2
    exit 1
fi

if [ -z "${GITHUB_APP_PRIVATE_KEY:-}" ]; then
    echo "Error: GITHUB_APP_PRIVATE_KEY is not set" >&2
    exit 1
fi

if [ -z "${GITHUB_APP_INSTALLATION_ID:-}" ]; then
    echo "Error: GITHUB_APP_INSTALLATION_ID is not set" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# Generate JWT (RS256)
# ---------------------------------------------------------------------------

b64url() {
    openssl base64 -A | tr '+/' '-_' | tr -d '='
}

NOW=$(date +%s)
IAT=$((NOW - 60))
EXP=$((NOW + 600))

HEADER=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
PAYLOAD=$(printf '{"iss":"%s","iat":%d,"exp":%d}' "$GITHUB_APP_ID" "$IAT" "$EXP" | b64url)

# Decode base64-encoded private key to a temp file
KEY_FILE=$(mktemp)
trap 'rm -f "$KEY_FILE"' EXIT

printf '%s' "$GITHUB_APP_PRIVATE_KEY" | base64 -d > "$KEY_FILE"
chmod 600 "$KEY_FILE"

SIGNATURE=$(printf '%s.%s' "$HEADER" "$PAYLOAD" | \
    openssl dgst -sha256 -sign "$KEY_FILE" -binary | b64url)

JWT="${HEADER}.${PAYLOAD}.${SIGNATURE}"

# ---------------------------------------------------------------------------
# Request Installation Token
# ---------------------------------------------------------------------------

RESPONSE=$(curl -s -w "\n%{http_code}" \
    -X POST \
    -H "Authorization: Bearer ${JWT}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    -H "User-Agent: agent0-github-app" \
    "https://api.github.com/app/installations/${GITHUB_APP_INSTALLATION_ID}/access_tokens")

HTTP_CODE=$(echo "$RESPONSE" | tail -1)
BODY=$(echo "$RESPONSE" | head -n -1)

if [ "$HTTP_CODE" -lt 200 ] || [ "$HTTP_CODE" -ge 300 ]; then
    echo "Error: GitHub API returned HTTP ${HTTP_CODE}" >&2
    echo "$BODY" >&2
    exit 1
fi

TOKEN=$(echo "$BODY" | grep -o '"token":"[^"]*"' | head -1 | cut -d'"' -f4)

if [ -z "$TOKEN" ]; then
    echo "Error: Failed to extract token from response" >&2
    echo "$BODY" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------------

if [ "${1:-}" = "--export" ]; then
    export GITHUB_TOKEN="$TOKEN"
    export GH_TOKEN="$TOKEN"
    echo "[generate-github-token] GITHUB_TOKEN exported (expires in ~1 hour)" >&2
else
    echo "$TOKEN"
fi
