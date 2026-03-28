#!/bin/bash

# Agent0 Status Script
# Shows status of all agent0 services

GREEN='\033[0;32m'
RED='\033[0;31m'
NC='\033[0m'

check_service() {
    local name="$1"
    local check="$2"
    if eval "$check" > /dev/null 2>&1; then
        echo -e "  $name: ${GREEN}running${NC}"
        return 0
    else
        echo -e "  $name: ${RED}stopped${NC}"
        return 1
    fi
}

echo "============================================================"
echo "Agent0 Status"
echo "============================================================"
echo ""
echo "Infrastructure:"
check_service "NATS (4222)     " "nc -z localhost 4222"
check_service "Ollama (11434)  " "curl -s http://localhost:11434/api/tags"

echo ""
echo "Agent0 Services:"
check_service "Daemon          " "pgrep -f 'ts-node src/daemon/index.ts'"

# Count slack bot processes (each bot spawns one ts-node src/slack/app.ts)
SLACK_COUNT=$(pgrep -f "ts-node src/slack/app.ts" 2>/dev/null | wc -l | tr -d ' ')
if [ "$SLACK_COUNT" -ge 2 ]; then
    echo -e "  Slack bots:     ${GREEN}running${NC} ($SLACK_COUNT instances)"
elif [ "$SLACK_COUNT" -eq 1 ]; then
    echo -e "  Slack bots:     ${YELLOW}partial${NC} (1 of 2 running)"
else
    echo -e "  Slack bots:     ${RED}stopped${NC}"
fi

echo ""
echo "Worktrees:"
cd /Users/mleung/dev/live-api 2>/dev/null && git worktree list | grep -c investigation | xargs -I{} echo "  Investigation worktrees: {}"

echo ""
echo "============================================================"
