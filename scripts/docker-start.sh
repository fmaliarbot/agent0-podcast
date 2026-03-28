#!/bin/bash
# Start agent0 services via Docker with secrets from ejson
#
# Decrypts secrets.local.ejson in memory and passes as env vars to docker-compose.
# No secrets are written to disk.

set -e

cd "$(dirname "$0")/.."

# Check for ejson file
if [[ ! -f "secrets.local.ejson" ]]; then
    echo "Error: secrets.local.ejson not found"
    echo "Copy secrets.example.ejson to secrets.local.ejson and configure your secrets"
    exit 1
fi

# Decrypt ejson and export as environment variables (in memory only)
echo "Decrypting secrets..."
eval "$(ejson decrypt secrets.local.ejson | jq -r '.environment | to_entries | .[] | "export \(.key)=\(.value | @sh)"')"

# Auth method selection for local development:
# If CLAUDE_CODE_OAUTH_TOKEN is set and ENVIRONMENT is not production,
# unset ANTHROPIC_API_KEY so Claude uses subscription billing (not pay-per-token)
if [[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" && "${ENVIRONMENT:-local}" != "production" ]]; then
    echo "Using OAuth token for Claude authentication (subscription billing)"
    unset ANTHROPIC_API_KEY
else
    echo "Using API key for Claude authentication (pay-per-token billing)"
fi

# Compile TypeScript before building Docker images
echo "Compiling TypeScript..."
npm run build

# Restart Ollama (required for SecurityGuard and ClassificationService)
echo "Restarting Ollama..."
pkill -9 -f "ollama serve" 2>/dev/null || true
ollama serve > /dev/null 2>&1 &
sleep 2
if curl -s http://localhost:11434/api/tags > /dev/null 2>&1; then
    echo "Ollama is running"
else
    echo "Warning: Ollama failed to start - SecurityGuard will be disabled"
fi

# Run docker-compose with --build to ensure code changes are picked up
# (it reads env vars via ${VAR:-} syntax in docker-compose.yml)
echo "Starting services..."
docker-compose up --build "$@"
