#!/bin/bash

# Agent0 Restart Script
# Convenience wrapper for: start-all.sh --force

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$SCRIPT_DIR/start-all.sh" --force "$@"
