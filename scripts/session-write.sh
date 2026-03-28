#!/bin/bash
# Write content to a file in the investigation session directory.
# SESSION_DIR is set by the daemon before spawning Claude CLI.
#
# Usage:
#   session-write.sh <filename> <content>
#   echo "content" | session-write.sh <filename> -
#   cat data.csv | session-write.sh output.csv -

set -euo pipefail

FILENAME="$1"
CONTENT="${2:-}"

if [ -z "$SESSION_DIR" ]; then
    echo "Error: SESSION_DIR not set" >&2
    exit 1
fi

if [ -z "$FILENAME" ]; then
    echo "Error: filename is required" >&2
    exit 1
fi

if [[ "$FILENAME" == *"/"* ]] || [[ "$FILENAME" == *".."* ]]; then
    echo "Error: filename must not contain path separators or .." >&2
    exit 1
fi

mkdir -p "$SESSION_DIR"

OUTPUT_PATH="$SESSION_DIR/$FILENAME"

if [ "$CONTENT" = "-" ]; then
    cat > "$OUTPUT_PATH"
else
    printf '%b' "$CONTENT" > "$OUTPUT_PATH"
fi

SIZE=$(wc -c < "$OUTPUT_PATH" | tr -d ' ')
echo "Wrote $SIZE bytes to $OUTPUT_PATH"
