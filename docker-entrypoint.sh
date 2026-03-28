#!/bin/bash
set -e

source "$(dirname "$0")/docker-common.sh"

# ─────────────────────────────────────────────────────────────────────────────
# When running in K8s the init container (docker-init.sh) already performed
# git clone, deps install, plugins, etc. and left a marker file.
# When running locally via docker-compose there is no init container, so this
# entrypoint performs the full setup — preserving backward compatibility.
# ─────────────────────────────────────────────────────────────────────────────

if [ -f "$INIT_MARKER" ]; then
    echo "[Entrypoint] Init marker found — skipping heavy setup (handled by init container)"

    # Re-establish ephemeral state that doesn't survive between containers
    # (env-derived token, /usr/local/bin helpers, and /opt/ejson/keys are not on the PVC)
    generate_github_app_token
    setup_git_config
    setup_credential_helpers
    setup_ejson_keys
else
    echo "[Entrypoint] No init marker — running full setup (local / docker-compose mode)"
    run_full_setup
fi

# ── DinD-dependent steps (always run — both local and K8s) ───────────────────

echo "[Entrypoint] Waiting for Docker daemon..."
for i in {1..30}; do
    if docker info >/dev/null 2>&1; then
        break
    fi
    sleep 1
done

# Start all DinD-dependent services in parallel
if [[ -f "$MAIN_REPO_PATH/docker/docker-compose.yml" ]]; then
    echo "[Entrypoint] Starting live-api test databases..."
    (cd "$MAIN_REPO_PATH" && docker compose -f docker/docker-compose.yml up -d) || echo "Warning: Failed to start test databases"
fi

if [[ -f "/app/templates/back-office-go/docker/docker-compose.yml" ]]; then
    echo "[Entrypoint] Starting Spanner emulator for back-office-go..."
    (
        docker compose -f /app/templates/back-office-go/docker/docker-compose.yml up -d || echo "Warning: Failed to start Spanner emulator"
        if [[ -f "/app/templates/back-office-go/docker/setup-spanner-emulator.sh" ]]; then
            bash /app/templates/back-office-go/docker/setup-spanner-emulator.sh /repos/back-office-go
        fi
    ) &
fi

if [[ -d "/repos/umbrella" ]] && [[ -f "/app/templates/umbrella/docker/setup-umbrella-dev.sh" ]]; then
    echo "[Entrypoint] Setting up umbrella dev container (dind + mise + Elixir)..."
    bash /app/templates/umbrella/docker/setup-umbrella-dev.sh &
fi

exec "$@"
