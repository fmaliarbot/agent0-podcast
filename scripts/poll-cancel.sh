#!/bin/bash
# Cancel a running poll watcher by deleting its JSON file.
# PollWatcher detects the deletion via fs.watch and clears the in-memory interval.
#
# Usage:
#   poll-cancel.sh --name "gha-deploy-123"

set -euo pipefail

POLL_DIR="${POLL_DIR:-/data/polls}"
NAME=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --name) NAME="$2"; shift 2 ;;
        *) echo "Error: Unknown argument: $1" >&2; exit 1 ;;
    esac
done

if [ -z "$NAME" ]; then
    echo "Error: --name is required" >&2
    exit 1
fi

POLL_FILE="$POLL_DIR/$NAME.json"

if [ ! -f "$POLL_FILE" ]; then
    echo "Error: No active poll found with name: $NAME" >&2
    exit 1
fi

rm "$POLL_FILE"
echo "Cancelled poll: $NAME"
