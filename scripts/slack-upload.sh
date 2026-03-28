#!/bin/bash
# Upload a file to the current Slack thread.
# Reads the Slack channel and thread from the session's .agent0.json metadata.
#
# Uses the two-step Slack upload API:
#   1. files.getUploadURLExternal - get a presigned URL
#   2. Upload file content to the presigned URL
#   3. files.completeUploadExternal - finalize and share to channel/thread
#
# Requires: SLACK_BOT_TOKEN_BOT1 or SLACK_BOT_TOKEN_BOT2 (from daemon env)
#
# Usage: slack-upload.sh <file_path> [session_dir]

set -euo pipefail

FILE_PATH="$1"
SESSION_DIR="${2:-}"

if [ ! -f "$FILE_PATH" ]; then
    echo "Error: File not found: $FILE_PATH" >&2
    exit 1
fi

BOT_TOKEN="${SLACK_BOT_TOKEN_BOT2:-${SLACK_BOT_TOKEN_BOT1:-}}"
if [ -z "$BOT_TOKEN" ]; then
    echo "Error: No Slack bot token available (SLACK_BOT_TOKEN_BOT1 or SLACK_BOT_TOKEN_BOT2)" >&2
    exit 1
fi

if [ -z "$SESSION_DIR" ]; then
    SESSION_DIR=$(echo "$FILE_PATH" | grep -o '/repos/sessions/investigation-[^/]*' 2>/dev/null || true)
fi

if [ -z "$SESSION_DIR" ] || [ ! -f "$SESSION_DIR/.agent0.json" ]; then
    echo "Error: Could not find .agent0.json. Provide session_dir as second argument." >&2
    exit 1
fi

CHANNEL=$(python3 -c "import json; print(json.load(open('$SESSION_DIR/.agent0.json'))['slackChannel'])")
THREAD_TS=$(python3 -c "import json; print(json.load(open('$SESSION_DIR/.agent0.json'))['slackThreadTs'])")

if [ -z "$CHANNEL" ] || [ -z "$THREAD_TS" ]; then
    echo "Error: slackChannel or slackThreadTs not found in .agent0.json" >&2
    exit 1
fi

FILENAME=$(basename "$FILE_PATH")
FILESIZE=$(wc -c < "$FILE_PATH" | tr -d ' ')

# Step 1: Get upload URL
UPLOAD_RESPONSE=$(curl -s -X POST "https://slack.com/api/files.getUploadURLExternal" \
    -H "Authorization: Bearer $BOT_TOKEN" \
    -H "Content-Type: application/x-www-form-urlencoded" \
    -d "filename=$FILENAME&length=$FILESIZE")

UPLOAD_OK=$(echo "$UPLOAD_RESPONSE" | python3 -c "import sys,json; print(json.load(sys.stdin).get('ok', False))" 2>/dev/null)
if [ "$UPLOAD_OK" != "True" ]; then
    ERROR=$(echo "$UPLOAD_RESPONSE" | python3 -c "import sys,json; print(json.load(sys.stdin).get('error', 'unknown'))" 2>/dev/null)
    echo "Error getting upload URL: $ERROR" >&2
    exit 1
fi

UPLOAD_URL=$(echo "$UPLOAD_RESPONSE" | python3 -c "import sys,json; print(json.load(sys.stdin)['upload_url'])")
FILE_ID=$(echo "$UPLOAD_RESPONSE" | python3 -c "import sys,json; print(json.load(sys.stdin)['file_id'])")

# Step 2: Upload file content
curl -s -X POST "$UPLOAD_URL" \
    -F "file=@$FILE_PATH" > /dev/null

# Step 3: Complete upload and share to channel/thread
COMPLETE_RESPONSE=$(curl -s -X POST "https://slack.com/api/files.completeUploadExternal" \
    -H "Authorization: Bearer $BOT_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"files\":[{\"id\":\"$FILE_ID\",\"title\":\"$FILENAME\"}],\"channel_id\":\"$CHANNEL\",\"thread_ts\":\"$THREAD_TS\"}")

COMPLETE_OK=$(echo "$COMPLETE_RESPONSE" | python3 -c "import sys,json; print(json.load(sys.stdin).get('ok', False))" 2>/dev/null)
if [ "$COMPLETE_OK" = "True" ]; then
    echo "Uploaded $FILENAME to Slack thread"
else
    ERROR=$(echo "$COMPLETE_RESPONSE" | python3 -c "import sys,json; print(json.load(sys.stdin).get('error', 'unknown'))" 2>/dev/null)
    echo "Error completing upload: $ERROR" >&2
    exit 1
fi
