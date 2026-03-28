#!/usr/bin/env bash
# =============================================================================
# Local test runner for Error Patrol (GitHub Action entrypoint)
#
# Usage:
#   # First, create .env.patrol with your secrets (see .env.patrol.example)
#   cp .env.patrol.example .env.patrol
#   # Edit .env.patrol with real values
#
#   # Then run:
#   ./scripts/test-error-patrol.sh              # cron mode (default)
#   ./scripts/test-error-patrol.sh cron         # explicit cron mode
#   ./scripts/test-error-patrol.sh pr_review 42 # review mode for PR #42
#
# The script builds TypeScript before running to ensure dist/ is up to date.
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

info()  { echo -e "${GREEN}[test-patrol]${NC} $*"; }
warn()  { echo -e "${YELLOW}[test-patrol]${NC} $*"; }
error() { echo -e "${RED}[test-patrol]${NC} $*" >&2; }

# ---------------------------------------------------------------------------
# Load env file
# ---------------------------------------------------------------------------

ENV_FILE="${REPO_ROOT}/.env.patrol"
if [[ ! -f "$ENV_FILE" ]]; then
  error "Missing ${ENV_FILE}"
  error "Copy .env.patrol.example to .env.patrol and fill in your secrets."
  exit 1
fi

# shellcheck disable=SC1090
set -a
source "$ENV_FILE"
set +a

# ---------------------------------------------------------------------------
# Parse args
# ---------------------------------------------------------------------------

MODE="${1:-cron}"
PR_NUM="${2:-}"

case "$MODE" in
  cron)
    export RUN_MODE=cron
    export GITHUB_EVENT_NAME=schedule
    ;;
  pr_review)
    if [[ -z "$PR_NUM" ]]; then
      error "pr_review mode requires a PR number: ./scripts/test-error-patrol.sh pr_review 42"
      exit 1
    fi
    export RUN_MODE=pr_review
    export GITHUB_EVENT_NAME=pull_request_review
    export PR_NUMBER="$PR_NUM"
    ;;
  *)
    error "Unknown mode: $MODE (expected: cron, pr_review)"
    exit 1
    ;;
esac

# ---------------------------------------------------------------------------
# Validate required env vars
# ---------------------------------------------------------------------------

MISSING=()
[[ -z "${GITHUB_REPOSITORY:-}" ]]  && MISSING+=("GITHUB_REPOSITORY")
# GitHub auth: either GH_TOKEN/GITHUB_TOKEN or App credentials
HAS_GH_TOKEN=false
[[ -n "${GH_TOKEN:-}" || -n "${GITHUB_TOKEN:-}" ]] && HAS_GH_TOKEN=true
HAS_GH_APP=false
[[ -n "${GITHUB_APP_ID:-}" && -n "${GITHUB_APP_PRIVATE_KEY:-}" && -n "${GITHUB_APP_INSTALLATION_ID:-}" ]] && HAS_GH_APP=true
if [[ "$HAS_GH_TOKEN" == "false" && "$HAS_GH_APP" == "false" ]]; then
  MISSING+=("GH_TOKEN or GITHUB_APP_ID+GITHUB_APP_PRIVATE_KEY+GITHUB_APP_INSTALLATION_ID")
fi
[[ -z "${DATADOG_API_KEY:-}" ]]    && MISSING+=("DATADOG_API_KEY")
[[ -z "${DATADOG_APP_KEY:-}" ]]    && MISSING+=("DATADOG_APP_KEY")
[[ -z "${DATADOG_SERVICE:-}" ]]    && MISSING+=("DATADOG_SERVICE")
[[ -z "${LINEAR_API_KEY:-}" ]]     && MISSING+=("LINEAR_API_KEY")
[[ -z "${ANTHROPIC_API_KEY:-}" ]]  && MISSING+=("ANTHROPIC_API_KEY")

if [[ ${#MISSING[@]} -gt 0 ]]; then
  error "Missing required environment variables in .env.patrol:"
  for var in "${MISSING[@]}"; do
    error "  - $var"
  done
  exit 1
fi

# Default GITHUB_WORKSPACE to cwd if not set
export GITHUB_WORKSPACE="${GITHUB_WORKSPACE:-$(pwd)}"

# Suppress gh pager
export GH_PAGER=""

# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------

info "Building TypeScript..."
cd "$REPO_ROOT"
npm run build 2>&1 | tail -3

if [[ ! -f "$REPO_ROOT/dist/github-action/entrypoint.js" ]]; then
  error "Build failed: dist/github-action/entrypoint.js not found"
  exit 1
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------

echo ""
info "=== Error Patrol Local Test ==="
info "Mode:       $MODE"
info "Repo:       ${GITHUB_REPOSITORY}"
info "Workspace:  ${GITHUB_WORKSPACE}"
info "Service:    ${DATADOG_SERVICE}"
info "Linear:     ${LINEAR_TEAM_KEY:-ROB}"
info "Max errors: ${MAX_ERRORS:-1}"
info "Debug:      ${AGENT0_DEBUG:-false}"
[[ -n "$PR_NUM" ]] && info "PR:         #${PR_NUM}"
echo ""

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------

info "Running entrypoint..."
echo ""

node "$REPO_ROOT/dist/github-action/entrypoint.js"
EXIT_CODE=$?

echo ""
if [[ $EXIT_CODE -eq 0 ]]; then
  info "Finished successfully (exit code 0)"
else
  error "Finished with errors (exit code $EXIT_CODE)"
fi

exit $EXIT_CODE
