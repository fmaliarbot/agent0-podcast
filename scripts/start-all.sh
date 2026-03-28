#!/bin/bash

# Agent0 Startup Script
# Starts all required services with dependency checking
#
# Usage:
#   ./start-all.sh          # Start services (skip if already running)
#   ./start-all.sh --force  # Force restart all services
#   ./start-all.sh -f       # Force restart all services

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT0_DIR="$(dirname "$SCRIPT_DIR")"
LOG_DIR="/tmp/agent0"

mkdir -p "$LOG_DIR"

# Parse arguments
FORCE_RESTART=false
for arg in "$@"; do
    case $arg in
        --force|-f)
            FORCE_RESTART=true
            ;;
    esac
done

# Colors
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

log_info() { echo -e "${GREEN}[✓]${NC} $1"; }
log_warn() { echo -e "${YELLOW}[!]${NC} $1"; }
log_error() { echo -e "${RED}[✗]${NC} $1"; }

echo "============================================================"
echo "Agent0 Startup"
if [ "$FORCE_RESTART" = true ]; then
    echo "(Force restart mode)"
fi
echo "============================================================"
echo ""

# -----------------------------------------------------------------------------
# Force restart: stop existing services first
# -----------------------------------------------------------------------------
if [ "$FORCE_RESTART" = true ]; then
    echo "Stopping existing services..."

    # Stop Slack bots
    pkill -f "ts-node src/slack/app.ts" 2>/dev/null && log_info "Stopped Slack bots" || true

    # Stop daemon
    pkill -f "ts-node src/daemon/index.ts" 2>/dev/null && log_info "Stopped daemon" || true

    # Stop Ollama
    pkill ollama 2>/dev/null && log_info "Stopped Ollama" || true

    # Stop SSH tunnel
    pkill -f "ssh.*5433.*fanatics-production-db" 2>/dev/null && log_info "Stopped SSH tunnel" || true

    # Stop NATS
    pkill nats-server 2>/dev/null && log_info "Stopped nats-server" || true
    docker stop agent0-nats 2>/dev/null && log_info "Stopped NATS docker" || true

    sleep 2
    echo ""
fi

# -----------------------------------------------------------------------------
# 1. NATS Server
# -----------------------------------------------------------------------------
echo "Checking NATS..."
if nc -z localhost 4222 2>/dev/null; then
    log_info "NATS already running on port 4222"
else
    log_warn "NATS not running, starting..."
    if command -v nats-server &>/dev/null; then
        nats-server -p 4222 > "$LOG_DIR/nats.log" 2>&1 &
        sleep 1
        if nc -z localhost 4222 2>/dev/null; then
            log_info "NATS started (nats-server)"
        else
            log_error "Failed to start NATS"
            exit 1
        fi
    elif command -v docker &>/dev/null; then
        docker run -d --name agent0-nats -p 4222:4222 nats:latest > /dev/null 2>&1 || \
        docker start agent0-nats > /dev/null 2>&1
        sleep 1
        log_info "NATS started (docker)"
    else
        log_error "Neither nats-server nor docker available. Install with: brew install nats-server"
        exit 1
    fi
fi

# -----------------------------------------------------------------------------
# 2. SSH Tunnel to Prod PostgreSQL
# -----------------------------------------------------------------------------
echo ""
BASTION_LOCAL_PORT="${BASTION_LOCAL_PORT:-5433}"
PROD_LIVE_DB_HOST="${PROD_LIVE_DB_HOST:-fanatics-production-db.cluster-ro-cnwchjx6obna.us-west-2.rds.amazonaws.com}"
PROD_LIVE_DB_PORT="${PROD_LIVE_DB_PORT:-5432}"
BASTION_SSH_USER="${BASTION_SSH_USER:-}"
BASTION_HOST="${BASTION_HOST:-}"
BASTION_SSH_KEY_PATH="${BASTION_SSH_KEY_PATH:-~/.ssh/id_rsa}"

echo "Checking SSH tunnel to prod PostgreSQL..."
if nc -z localhost "$BASTION_LOCAL_PORT" 2>/dev/null; then
    log_info "SSH tunnel already running on port $BASTION_LOCAL_PORT"
elif [ -n "$BASTION_HOST" ] && [ -n "$BASTION_SSH_USER" ]; then
    log_warn "SSH tunnel not running, starting..."
    ssh -f -N \
        -L "${BASTION_LOCAL_PORT}:${PROD_LIVE_DB_HOST}:${PROD_LIVE_DB_PORT}" \
        "${BASTION_SSH_USER}@${BASTION_HOST}" \
        -i "$BASTION_SSH_KEY_PATH" \
        -o ServerAliveInterval=60 \
        -o ServerAliveCountMax=3
    sleep 1
    if nc -z localhost "$BASTION_LOCAL_PORT" 2>/dev/null; then
        log_info "SSH tunnel started (port $BASTION_LOCAL_PORT -> prod PostgreSQL)"
    else
        log_warn "Failed to start SSH tunnel. Prod PostgreSQL queries will not work."
        log_warn "You may need to manually run: ssh -f -N -L ${BASTION_LOCAL_PORT}:${PROD_LIVE_DB_HOST}:${PROD_LIVE_DB_PORT} ${BASTION_SSH_USER}@${BASTION_HOST}"
    fi
else
    log_warn "BASTION_HOST or BASTION_SSH_USER not set. Skipping SSH tunnel to prod PostgreSQL."
fi

# -----------------------------------------------------------------------------
# 3. Ollama (for Guard LLM)
# -----------------------------------------------------------------------------
echo ""
echo "Checking Ollama..."
if curl -s http://localhost:11434/api/tags > /dev/null 2>&1; then
    log_info "Ollama already running"

    # Check if model is available
    if curl -s http://localhost:11434/api/tags | grep -q "llama3.2:3b"; then
        log_info "Guard model (llama3.2:3b) available"
    else
        log_warn "Guard model not found, pulling llama3.2:3b..."
        ollama pull llama3.2:3b
    fi
else
    log_warn "Ollama not running, starting..."
    if command -v ollama &>/dev/null; then
        ollama serve > "$LOG_DIR/ollama.log" 2>&1 &
        sleep 3
        if curl -s http://localhost:11434/api/tags > /dev/null 2>&1; then
            log_info "Ollama started"

            # Pull model if needed
            if ! curl -s http://localhost:11434/api/tags | grep -q "llama3.2:3b"; then
                log_warn "Pulling guard model (llama3.2:3b)..."
                ollama pull llama3.2:3b
            fi
        else
            log_error "Failed to start Ollama"
            log_warn "Continuing without LLM guard (regex-only protection)"
        fi
    else
        log_warn "Ollama not installed. Install with: brew install ollama"
        log_warn "Continuing without LLM guard (regex-only protection)"
    fi
fi

# -----------------------------------------------------------------------------
# 4. Agent0 Daemon
# -----------------------------------------------------------------------------
echo ""
echo "Checking Agent0 Daemon..."
if pgrep -f "ts-node src/daemon/index.ts" > /dev/null 2>&1; then
    log_info "Daemon already running"
else
    log_warn "Daemon not running, starting..."
    cd "$AGENT0_DIR"
    npm run dev:daemon > "$LOG_DIR/daemon.log" 2>&1 &
    sleep 3
    if pgrep -f "ts-node src/daemon/index.ts" > /dev/null 2>&1; then
        log_info "Daemon started"
    else
        log_error "Failed to start daemon. Check $LOG_DIR/daemon.log"
        exit 1
    fi
fi

# -----------------------------------------------------------------------------
# 5. Slack Bots
# -----------------------------------------------------------------------------
echo ""
echo "Checking Slack Bots..."

# Count running slack bot processes
SLACK_BOT_COUNT=$(pgrep -f "ts-node src/slack/app.ts" 2>/dev/null | wc -l | tr -d ' ')

# Primary bot (need at least 1 process)
if [ "$SLACK_BOT_COUNT" -ge 1 ]; then
    log_info "Primary Slack bot already running"
else
    log_warn "Primary Slack bot not running, starting..."
    cd "$AGENT0_DIR"
    npm run dev:slack > "$LOG_DIR/slack-primary.log" 2>&1 &
    sleep 2
    log_info "Primary Slack bot started"
fi

# Bot2 (need 2 processes total)
# Re-count after potentially starting primary
SLACK_BOT_COUNT=$(pgrep -f "ts-node src/slack/app.ts" 2>/dev/null | wc -l | tr -d ' ')
if [ "$SLACK_BOT_COUNT" -ge 2 ]; then
    log_info "Slack bot2 already running"
else
    log_warn "Slack bot2 not running, starting..."
    cd "$AGENT0_DIR"
    npm run dev:slack:bot2 > "$LOG_DIR/slack-bot2.log" 2>&1 &
    sleep 2
    log_info "Slack bot2 started"
fi

# -----------------------------------------------------------------------------
# Summary
# -----------------------------------------------------------------------------
echo ""
echo "============================================================"
echo "Agent0 Status"
echo "============================================================"
echo ""
echo "Services:"
nc -z localhost 4222 2>/dev/null && echo "  NATS:          running (port 4222)" || echo "  NATS:          NOT RUNNING"
nc -z localhost 5433 2>/dev/null && echo "  SSH tunnel:    running (port 5433 -> prod PostgreSQL)" || echo "  SSH tunnel:    NOT RUNNING (prod DB queries will fail)"
curl -s http://localhost:11434/api/tags > /dev/null 2>&1 && echo "  Ollama:        running (port 11434)" || echo "  Ollama:        NOT RUNNING (guard will use regex-only)"
pgrep -f "ts-node src/daemon/index.ts" > /dev/null 2>&1 && echo "  Daemon:        running" || echo "  Daemon:        NOT RUNNING"
pgrep -f "ts-node src/slack/app.ts" > /dev/null 2>&1 && echo "  Slack bots:    running" || echo "  Slack bots:    NOT RUNNING"
echo ""
echo "Logs:"
echo "  $LOG_DIR/nats.log"
echo "  $LOG_DIR/ollama.log"
echo "  $LOG_DIR/daemon.log"
echo "  $LOG_DIR/slack-primary.log"
echo "  $LOG_DIR/slack-bot2.log"
echo ""
echo "To stop all: ./scripts/stop-all.sh"
echo "============================================================"
