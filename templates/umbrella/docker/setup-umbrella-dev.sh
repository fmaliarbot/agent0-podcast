#!/bin/bash
# Build and start the umbrella dev container, then run its setup.sh.
# The umbrella .cursor/Dockerfile provides a full dind environment with mise.
# setup.sh starts Docker daemon + Postgres/RabbitMQ inside the container,
# installs Elixir via mise, and runs mix setup.
set -e

CONTAINER_NAME="umbrella-dev"
COMPOSE_FILE="/app/templates/umbrella/docker/docker-compose.yml"

if [[ ! -d "/repos/umbrella" ]]; then
    echo "[Umbrella] /repos/umbrella not found, skipping"
    exit 0
fi

if [[ ! -f "/repos/umbrella/.cursor/Dockerfile" ]]; then
    echo "[Umbrella] /repos/umbrella/.cursor/Dockerfile not found, skipping"
    exit 0
fi

echo "[Umbrella] Building and starting umbrella dev container..."
docker compose -f "$COMPOSE_FILE" up -d --build || {
    echo "[Umbrella] WARNING: Failed to start umbrella dev container"
    exit 1
}

echo "[Umbrella] Waiting for container..."
for i in $(seq 1 30); do
    if docker exec "$CONTAINER_NAME" true 2>/dev/null; then
        break
    fi
    sleep 1
done

if ! docker exec "$CONTAINER_NAME" true 2>/dev/null; then
    echo "[Umbrella] ERROR: Container not reachable after 30s"
    exit 1
fi

echo "[Umbrella] Fixing volume ownership (mounted as root, container runs as ubuntu)..."
docker exec "$CONTAINER_NAME" sudo chown -R ubuntu:ubuntu /repos/umbrella

echo "[Umbrella] Running umbrella setup.sh (this may take several minutes)..."
docker exec -e UMBRELLA_SOPS_AGE_KEY="$UMBRELLA_SOPS_AGE_KEY" \
    "$CONTAINER_NAME" bash /repos/umbrella/.cursor/setup.sh

echo "[Umbrella] Dev container ready"
echo "[Umbrella] Run tests with: docker exec umbrella-dev bash -lc 'cd /repos/umbrella && eval \"\$(mise env)\" && mix test'"
