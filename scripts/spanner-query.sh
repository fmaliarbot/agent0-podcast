#!/bin/bash
# Query Google Cloud Spanner via REST API using service account JWT auth.
# Requires: GCP_SERVICE_ACCOUNT_TOKEN (full SA JSON),
#           BO_SPANNER_INSTANCE_ID, BO_SPANNER_DATABASE_ID
# Project ID is extracted from the SA JSON.
#
# Usage: spanner-query.sh "SELECT * FROM invoices LIMIT 5"

set -euo pipefail

SQL="$1"

if [ -z "$GCP_SERVICE_ACCOUNT_TOKEN" ]; then
    echo '{"error": "GCP_SERVICE_ACCOUNT_TOKEN must be set (full service account JSON)"}' >&2
    exit 1
fi

if [ -z "$BO_SPANNER_INSTANCE_ID" ] || [ -z "$BO_SPANNER_DATABASE_ID" ]; then
    echo '{"error": "BO_SPANNER_INSTANCE_ID and BO_SPANNER_DATABASE_ID must be set"}' >&2
    exit 1
fi

SA_EMAIL=$(printf '%s' "$GCP_SERVICE_ACCOUNT_TOKEN" | python3 -c "import sys,json; print(json.load(sys.stdin)['client_email'])")
SA_KEY=$(printf '%s' "$GCP_SERVICE_ACCOUNT_TOKEN" | python3 -c "import sys,json; print(json.load(sys.stdin)['private_key'])")
PROJECT=$(printf '%s' "$GCP_SERVICE_ACCOUNT_TOKEN" | python3 -c "import sys,json; print(json.load(sys.stdin)['project_id'])")

INSTANCE="$BO_SPANNER_INSTANCE_ID"
DATABASE="$BO_SPANNER_DATABASE_ID"
DB_PATH="projects/$PROJECT/instances/$INSTANCE/databases/$DATABASE"

b64url() {
    openssl base64 -e -A | tr '+/' '-_' | tr -d '='
}

NOW=$(date +%s)
EXP=$((NOW + 3600))

HEADER=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
CLAIMS=$(printf '{"iss":"%s","scope":"https://www.googleapis.com/auth/spanner.data","aud":"https://oauth2.googleapis.com/token","iat":%d,"exp":%d}' \
    "$SA_EMAIL" "$NOW" "$EXP" | b64url)

SIGNATURE=$(printf '%s.%s' "$HEADER" "$CLAIMS" | \
    openssl dgst -sha256 -sign <(printf '%s' "$SA_KEY") -binary | b64url)

JWT="${HEADER}.${CLAIMS}.${SIGNATURE}"

TOKEN=$(curl -s -X POST "https://oauth2.googleapis.com/token" \
    -H "Content-Type: application/x-www-form-urlencoded" \
    -d "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${JWT}" | \
    python3 -c "import sys,json; print(json.load(sys.stdin)['access_token'])")

SESSION=$(curl -s -X POST "https://spanner.googleapis.com/v1/${DB_PATH}/sessions" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d '{}' | python3 -c "import sys,json; print(json.load(sys.stdin)['name'])")

curl -s -X POST "https://spanner.googleapis.com/v1/${SESSION}:executeSql" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"sql\": $(python3 -c "import json,sys; print(json.dumps(sys.argv[1]))" "$SQL")}"
