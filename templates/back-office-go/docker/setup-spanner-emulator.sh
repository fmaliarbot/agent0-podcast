#!/bin/bash
# Setup Spanner emulator instance, database, and run migrations.
# Uses curl against the emulator REST API (no gcloud CLI required).
set -e

SPANNER_PROJECT="${BO_SPANNER_PROJECT_ID:-backoffice-dev-453723}"
SPANNER_INSTANCE="${BO_SPANNER_INSTANCE_ID:-backoffice-dev}"
SPANNER_DATABASE="${BO_SPANNER_DATABASE_ID:-bo_dev_db}"
EMULATOR_HOST="localhost:9020"

export SPANNER_EMULATOR_HOST=localhost:9010

echo "[Spanner] Waiting for emulator..."
for i in $(seq 1 30); do
    if curl -sf "http://$EMULATOR_HOST/v1/projects/$SPANNER_PROJECT/instances" >/dev/null 2>&1; then
        echo "[Spanner] Emulator REST API is ready"
        break
    fi
    sleep 1
done

if ! curl -sf "http://$EMULATOR_HOST/v1/projects/$SPANNER_PROJECT/instances" >/dev/null 2>&1; then
    echo "[Spanner] ERROR: Emulator REST API not reachable after 30s"
    exit 1
fi

echo "[Spanner] Creating instance..."
curl -sf -X POST "http://$EMULATOR_HOST/v1/projects/$SPANNER_PROJECT/instances" \
    -H "Content-Type: application/json" \
    -d "{
        \"instanceId\": \"$SPANNER_INSTANCE\",
        \"instance\": {
            \"config\": \"projects/$SPANNER_PROJECT/instanceConfigs/emulator-config\",
            \"displayName\": \"Back Office Emulator Instance\",
            \"nodeCount\": 1
        }
    }" 2>/dev/null || echo "[Spanner] Instance already exists"

echo "[Spanner] Creating database..."
curl -sf -X POST "http://$EMULATOR_HOST/v1/projects/$SPANNER_PROJECT/instances/$SPANNER_INSTANCE/databases" \
    -H "Content-Type: application/json" \
    -d "{
        \"createStatement\": \"CREATE DATABASE \`$SPANNER_DATABASE\`\"
    }" 2>/dev/null || echo "[Spanner] Database already exists"

REPO_PATH="${1:-/repos/back-office-go}"
MIGRATIONS_DIR="$REPO_PATH/db/migrations"

if command -v migrate &>/dev/null && [ -d "$MIGRATIONS_DIR" ]; then
    SPANNER_DSN="spanner://projects/$SPANNER_PROJECT/instances/$SPANNER_INSTANCE/databases/$SPANNER_DATABASE?x-clean-statements=true"
    echo "[Spanner] Running migrations from $MIGRATIONS_DIR..."
    migrate -database "$SPANNER_DSN" -path "$MIGRATIONS_DIR" up 2>&1 || echo "[Spanner] Migrations already up-to-date or failed"
else
    echo "[Spanner] Skipping migrations (migrate tool or migrations dir not found)"
fi

echo "[Spanner] Emulator setup complete"
