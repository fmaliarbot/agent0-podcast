#!/bin/bash
# Register a background poll watcher for an async job.
# Writes a JSON definition to /data/polls/ which the PollWatcher service picks up via fs.watch.
#
# Required env vars (set by daemon): SESSION_ID, SLACK_CHANNEL, SLACK_THREAD_TS, BOT_ID
# Falls back to reading from SESSION_DIR/.agent0.json if env vars aren't set.
#
# Usage:
#   poll-register.sh \
#     --name "gha-deploy-123" \
#     --check "gh run view 123 --repo org/repo" \
#     --expected-duration 600 \
#     --prompt "The deploy job completed. Result: {{result}}" \
#     --app "live-api"
#
# --complete is optional. If provided, acts as a fast-path: when stdout exactly
# matches a completion value, the poll completes immediately without Sonnet.
# If omitted, Sonnet interprets the raw check output to detect completion.

set -euo pipefail

POLL_DIR="${POLL_DIR:-/data/polls}"

# Defaults
NAME=""
CHECK_CMD=""
COMPLETE_VALUES=()
RESULT_CMD=""
EXPECTED_DURATION=""
INTERVAL=""
MAX_ATTEMPTS=""
HEARTBEAT_EVERY=10
ERROR_THRESHOLD=5
PROMPT_TEMPLATE=""
APP="all"

# Parse arguments
while [[ $# -gt 0 ]]; do
    case "$1" in
        --name) NAME="$2"; shift 2 ;;
        --check) CHECK_CMD="$2"; shift 2 ;;
        --complete) COMPLETE_VALUES+=("$2"); shift 2 ;;
        --result) RESULT_CMD="$2"; shift 2 ;;
        --expected-duration) EXPECTED_DURATION="$2"; shift 2 ;;
        --interval) INTERVAL="$2"; shift 2 ;;
        --max-attempts) MAX_ATTEMPTS="$2"; shift 2 ;;
        --heartbeat-every) HEARTBEAT_EVERY="$2"; shift 2 ;;
        --error-threshold) ERROR_THRESHOLD="$2"; shift 2 ;;
        --prompt) PROMPT_TEMPLATE="$2"; shift 2 ;;
        --app) APP="$2"; shift 2 ;;
        --session-id) SESSION_ID="$2"; shift 2 ;;
        --channel) SLACK_CHANNEL="$2"; shift 2 ;;
        --thread-ts) SLACK_THREAD_TS="$2"; shift 2 ;;
        --bot-id) BOT_ID="$2"; shift 2 ;;
        *) echo "Error: Unknown argument: $1" >&2; exit 1 ;;
    esac
done

# Validate required arguments
if [ -z "$NAME" ]; then
    echo "Error: --name is required" >&2
    exit 1
fi

if [ -z "$CHECK_CMD" ]; then
    echo "Error: --check is required" >&2
    exit 1
fi

if [ -z "$PROMPT_TEMPLATE" ]; then
    PROMPT_TEMPLATE="The async job \"$NAME\" completed. Result: {{result}}"
fi

# Validate check/result commands don't contain obvious injection patterns
for cmd_val in "$CHECK_CMD" "$RESULT_CMD"; do
    if [ -n "$cmd_val" ]; then
        if echo "$cmd_val" | grep -qE '(;|&&|\|\||`|\$\()'; then
            echo "Error: Command contains disallowed patterns (;, &&, ||, backticks, \$()). Only simple commands are allowed." >&2
            exit 1
        fi
    fi
done

# Resolve session context from env vars or .agent0.json
if [ -z "${SESSION_ID:-}" ] && [ -n "${SESSION_DIR:-}" ] && [ -f "$SESSION_DIR/.agent0.json" ]; then
    SESSION_ID=$(python3 -c "import json; print(json.load(open('$SESSION_DIR/.agent0.json'))['sessionId'])")
fi
if [ -z "${SLACK_CHANNEL:-}" ] && [ -n "${SESSION_DIR:-}" ] && [ -f "$SESSION_DIR/.agent0.json" ]; then
    SLACK_CHANNEL=$(python3 -c "import json; print(json.load(open('$SESSION_DIR/.agent0.json')).get('slackChannel', ''))")
fi
if [ -z "${SLACK_THREAD_TS:-}" ] && [ -n "${SESSION_DIR:-}" ] && [ -f "$SESSION_DIR/.agent0.json" ]; then
    SLACK_THREAD_TS=$(python3 -c "import json; print(json.load(open('$SESSION_DIR/.agent0.json')).get('slackThreadTs', ''))")
fi
if [ -z "${BOT_ID:-}" ] && [ -n "${SESSION_DIR:-}" ] && [ -f "$SESSION_DIR/.agent0.json" ]; then
    BOT_ID=$(python3 -c "import json; print(json.load(open('$SESSION_DIR/.agent0.json')).get('botId', 'bot1'))")
fi

if [ -z "${SESSION_ID:-}" ]; then
    echo "Error: SESSION_ID not set and could not be read from .agent0.json" >&2
    exit 1
fi

# Check for duplicate — reject if a poll already exists for this sessionId
if [ -d "$POLL_DIR" ]; then
    for existing_file in "$POLL_DIR"/*.json; do
        [ -f "$existing_file" ] || continue
        existing_session=$(python3 -c "import json; print(json.load(open('$existing_file')).get('sessionId', ''))" 2>/dev/null || true)
        if [ "$existing_session" = "$SESSION_ID" ]; then
            existing_name=$(python3 -c "import json; print(json.load(open('$existing_file')).get('name', 'unknown'))" 2>/dev/null || true)
            echo "Error: A poll is already active for this session (name: $existing_name)" >&2
            exit 1
        fi
    done
fi

# Build completion values JSON array (may be empty)
COMPLETE_JSON="["
first=true
for val in "${COMPLETE_VALUES[@]}"; do
    if [ "$first" = true ]; then
        first=false
    else
        COMPLETE_JSON+=","
    fi
    COMPLETE_JSON+="\"$val\""
done
COMPLETE_JSON+="]"

# Calculate interval from expected duration if not explicitly set
CALCULATED_INTERVAL=""
CALCULATED_MAX=""
if [ -n "$EXPECTED_DURATION" ]; then
    CALCULATED_INTERVAL=$(python3 -c "
d = int($EXPECTED_DURATION)
if d <= 120: print(10)
elif d <= 600: print(20)
elif d <= 1800: print(45)
elif d <= 7200: print(90)
else: print(180)
")
    CALCULATED_MAX=$(python3 -c "
import math
d = int($EXPECTED_DURATION)
if d <= 120: i = 10
elif d <= 600: i = 20
elif d <= 1800: i = 45
elif d <= 7200: i = 90
else: i = 180
print(min(math.ceil((d * 2) / i), 720))
")
fi

# Use explicit values if provided, otherwise calculated, otherwise defaults
FINAL_INTERVAL="${INTERVAL:-${CALCULATED_INTERVAL:-30}}"
FINAL_MAX="${MAX_ATTEMPTS:-${CALCULATED_MAX:-120}}"

# Enforce guardrails
if [ "$FINAL_INTERVAL" -lt 10 ]; then
    FINAL_INTERVAL=10
fi
if [ "$FINAL_MAX" -gt 720 ]; then
    FINAL_MAX=720
fi

# Create poll directory if needed
mkdir -p "$POLL_DIR"

# Build JSON using python3 for safe escaping
python3 -c "
import json, sys
poll = {
    'name': sys.argv[1],
    'sessionId': sys.argv[2],
    'checkCommand': sys.argv[3],
    'intervalSeconds': int(sys.argv[4]),
    'maxAttempts': int(sys.argv[5]),
    'heartbeatEvery': int(sys.argv[6]),
    'errorThreshold': int(sys.argv[7]),
    'promptTemplate': sys.argv[8],
    'slackChannel': sys.argv[9],
    'slackThreadTs': sys.argv[10],
    'botId': sys.argv[11],
    'app': sys.argv[12],
    'createdAt': __import__('datetime').datetime.utcnow().isoformat() + 'Z',
    'attempts': 0,
    'consecutiveErrors': 0,
}
complete_values = json.loads(sys.argv[13])
if complete_values:
    poll['completionValues'] = complete_values
result_cmd = sys.argv[14]
if result_cmd:
    poll['resultCommand'] = result_cmd
expected_duration = sys.argv[15]
if expected_duration:
    poll['expectedDurationSeconds'] = int(expected_duration)
json.dump(poll, open(sys.argv[16], 'w'), indent=2)
" "$NAME" "$SESSION_ID" "$CHECK_CMD" "$FINAL_INTERVAL" "$FINAL_MAX" \
  "$HEARTBEAT_EVERY" "$ERROR_THRESHOLD" "$PROMPT_TEMPLATE" \
  "${SLACK_CHANNEL:-}" "${SLACK_THREAD_TS:-}" "${BOT_ID:-bot1}" "$APP" \
  "$COMPLETE_JSON" "$RESULT_CMD" "${EXPECTED_DURATION:-}" "$POLL_DIR/$NAME.json"

# Build summary message
SUMMARY="Registered poll: $NAME (session: $SESSION_ID, interval: ${FINAL_INTERVAL}s, max: $FINAL_MAX attempts"
if [ -n "$EXPECTED_DURATION" ]; then
    EST_MIN=$((EXPECTED_DURATION / 60))
    SUMMARY+=", est. ~${EST_MIN}min"
fi
if [ ${#COMPLETE_VALUES[@]} -gt 0 ]; then
    SUMMARY+=", fast-path: ${COMPLETE_VALUES[*]}"
else
    SUMMARY+=", completion: Sonnet-interpreted"
fi
SUMMARY+=")"
echo "$SUMMARY"
