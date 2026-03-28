#!/bin/bash

# Agent0 Shutdown Script
# Stops all agent0 services (but leaves NATS and Ollama running)

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

log_info() { echo -e "${GREEN}[✓]${NC} $1"; }
log_warn() { echo -e "${YELLOW}[!]${NC} $1"; }

echo "============================================================"
echo "Agent0 Shutdown"
echo "============================================================"
echo ""

# Stop Slack bots
echo "Stopping Slack bots..."
pkill -f "ts-node src/slack/app.ts" 2>/dev/null && log_info "Slack bots stopped" || log_warn "No Slack bots running"

# Stop daemon
echo "Stopping daemon..."
pkill -f "ts-node src/daemon/index.ts" 2>/dev/null && log_info "Daemon stopped" || log_warn "No daemon running"

echo ""
echo "Note: NATS and Ollama left running (shared services)"
echo "To stop NATS:   pkill nats-server  OR  docker stop agent0-nats"
echo "To stop Ollama: pkill ollama"
echo ""
echo "============================================================"
