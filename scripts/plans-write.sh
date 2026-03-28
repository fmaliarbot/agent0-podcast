#!/bin/bash
# Write content to a file in the plans worktree directory.
# PLANS_DIR is set by the daemon before spawning Claude CLI.
#
# Unlike session-write, this allows subdirectory paths (e.g. instant-rips/IRB-123-slug.md)
# but still prevents path traversal outside PLANS_DIR.
#
# Usage:
#   plans-write.sh <relative-path> <content>
#   echo "content" | plans-write.sh <relative-path> -
#   cat plan.md | plans-write.sh instant-rips/IRB-123-fix.md -

set -euo pipefail

RELPATH="$1"
CONTENT="${2:-}"

if [ -z "$PLANS_DIR" ]; then
    echo "Error: PLANS_DIR not set" >&2
    exit 1
fi

if [ -z "$RELPATH" ]; then
    echo "Error: relative path is required" >&2
    exit 1
fi

if [[ "$RELPATH" == /* ]] || [[ "$RELPATH" == *".."* ]]; then
    echo "Error: path must be relative and must not contain .." >&2
    exit 1
fi

OUTPUT_PATH="$PLANS_DIR/$RELPATH"
mkdir -p "$(dirname "$OUTPUT_PATH")"

if [ "$CONTENT" = "-" ]; then
    cat > "$OUTPUT_PATH"
else
    printf '%b' "$CONTENT" > "$OUTPUT_PATH"
fi

SIZE=$(wc -c < "$OUTPUT_PATH" | tr -d ' ')
echo "Wrote $SIZE bytes to $OUTPUT_PATH"
