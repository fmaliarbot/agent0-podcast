#!/bin/bash
set -e
#
# K8s init container script.
# Runs heavy setup (git clone, deps, plugins) before the daemon starts.
# Writes a marker file so docker-entrypoint.sh knows to skip these steps.
#

source "$(dirname "$0")/docker-common.sh"

echo "[Init] Starting K8s init container setup..."

run_full_setup

touch "$INIT_MARKER"
echo "[Init] All initialization complete — marker written to $INIT_MARKER"
