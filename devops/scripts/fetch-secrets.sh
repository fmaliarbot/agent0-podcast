#!/bin/bash

# =============================================================================
# Fetch Agent0 Secrets from AWS Secrets Manager
# =============================================================================
#
# This script fetches secrets from AWS Secrets Manager and writes them to
# the appropriate .env files for agent0.
#
# Prerequisites:
#   - AWS CLI configured with appropriate credentials
#   - jq installed for JSON parsing
#
# Usage:
#   ./fetch-secrets.sh [environment]
#
# Environments:
#   production (default)
#   development
#

set -e

ENVIRONMENT="${1:-production}"
SECRET_ID="agent0/${ENVIRONMENT}"
AGENT0_DIR="${HOME}/agent0"

echo "=============================================="
echo "Fetching Agent0 Secrets"
echo "=============================================="
echo "Environment: ${ENVIRONMENT}"
echo "Secret ID: ${SECRET_ID}"
echo "Agent0 Dir: ${AGENT0_DIR}"
echo ""

# Check prerequisites
if ! command -v aws &> /dev/null; then
    echo "❌ Error: AWS CLI not installed"
    exit 1
fi

if ! command -v jq &> /dev/null; then
    echo "❌ Error: jq not installed"
    exit 1
fi

# Fetch secrets
echo "⏳ Fetching secrets from AWS Secrets Manager..."

SECRETS=$(aws secretsmanager get-secret-value \
    --secret-id "${SECRET_ID}" \
    --query 'SecretString' \
    --output text 2>/dev/null)

if [ -z "$SECRETS" ]; then
    echo "❌ Error: Failed to fetch secrets or secret is empty"
    exit 1
fi

echo "✅ Secrets fetched successfully"
echo ""

# Extract and write Slack credentials (bot1)
echo "📝 Writing Slack bot1 credentials..."
SLACK_BOT_TOKEN_BOT1=$(echo "$SECRETS" | jq -r '.SLACK_BOT_TOKEN_BOT1 // empty')
SLACK_SIGNING_SECRET_BOT1=$(echo "$SECRETS" | jq -r '.SLACK_SIGNING_SECRET_BOT1 // empty')
SLACK_APP_TOKEN_BOT1=$(echo "$SECRETS" | jq -r '.SLACK_APP_TOKEN_BOT1 // empty')

if [ -n "$SLACK_BOT_TOKEN_BOT1" ]; then
    cat >> "${AGENT0_DIR}/.env" << EOF

# Slack Bot1 (from AWS Secrets Manager)
SLACK_BOT_TOKEN_BOT1=${SLACK_BOT_TOKEN_BOT1}
SLACK_SIGNING_SECRET_BOT1=${SLACK_SIGNING_SECRET_BOT1}
SLACK_APP_TOKEN_BOT1=${SLACK_APP_TOKEN_BOT1}
EOF
    echo "✅ Slack bot1 credentials written"
else
    echo "⚠️  No Slack bot1 credentials found"
fi

# Extract and write Slack credentials (bot2)
echo "📝 Writing Slack bot2 credentials..."
SLACK_BOT_TOKEN_BOT2=$(echo "$SECRETS" | jq -r '.SLACK_BOT_TOKEN_BOT2 // empty')
SLACK_SIGNING_SECRET_BOT2=$(echo "$SECRETS" | jq -r '.SLACK_SIGNING_SECRET_BOT2 // empty')
SLACK_APP_TOKEN_BOT2=$(echo "$SECRETS" | jq -r '.SLACK_APP_TOKEN_BOT2 // empty')

if [ -n "$SLACK_BOT_TOKEN_BOT2" ]; then
    cat > "${AGENT0_DIR}/.env.bot2" << EOF
# Slack Bot2 credentials (from AWS Secrets Manager)
SLACK_BOT_TOKEN_BOT2=${SLACK_BOT_TOKEN_BOT2}
SLACK_SIGNING_SECRET_BOT2=${SLACK_SIGNING_SECRET_BOT2}
SLACK_APP_TOKEN_BOT2=${SLACK_APP_TOKEN_BOT2}
EOF
    chmod 600 "${AGENT0_DIR}/.env.bot2"
    echo "✅ Slack bot2 credentials written to .env.bot2"
else
    echo "⚠️  No Slack bot2 credentials found"
fi

# Extract and write Datadog credentials
echo "📝 Writing Datadog credentials..."
DD_API_KEY=$(echo "$SECRETS" | jq -r '.DD_API_KEY // empty')
DD_APP_KEY=$(echo "$SECRETS" | jq -r '.DD_APP_KEY // empty')

if [ -n "$DD_API_KEY" ]; then
    cat >> "${AGENT0_DIR}/.env" << EOF

# Datadog (from AWS Secrets Manager)
DD_API_KEY=${DD_API_KEY}
DD_APP_KEY=${DD_APP_KEY}
EOF
    echo "✅ Datadog credentials written"
else
    echo "⚠️  No Datadog credentials found"
fi

# Extract and write Linear credentials
echo "📝 Writing Linear credentials..."
LINEAR_API_KEY=$(echo "$SECRETS" | jq -r '.LINEAR_API_KEY // empty')

if [ -n "$LINEAR_API_KEY" ]; then
    cat >> "${AGENT0_DIR}/.env" << EOF

# Linear (from AWS Secrets Manager)
LINEAR_API_KEY=${LINEAR_API_KEY}
EOF
    echo "✅ Linear credentials written"
else
    echo "⚠️  No Linear credentials found"
fi

# Extract and write database credentials
echo "📝 Writing database credentials..."
DB_USER=$(echo "$SECRETS" | jq -r '.DB_USER // empty')
DB_PASSWORD=$(echo "$SECRETS" | jq -r '.DB_PASSWORD // empty')

if [ -n "$DB_USER" ]; then
    cat >> "${AGENT0_DIR}/.env" << EOF

# Database credentials (from AWS Secrets Manager)
DB_USER=${DB_USER}
DB_PASSWORD=${DB_PASSWORD}
EOF
    echo "✅ Database credentials written"
else
    echo "⚠️  No database credentials found"
fi

# Extract and write Anthropic API key (for Claude CLI)
echo "📝 Writing Anthropic credentials..."
ANTHROPIC_API_KEY=$(echo "$SECRETS" | jq -r '.ANTHROPIC_API_KEY // empty')

if [ -n "$ANTHROPIC_API_KEY" ]; then
    cat >> "${AGENT0_DIR}/.env" << EOF

# Anthropic (from AWS Secrets Manager)
ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}
EOF
    echo "✅ Anthropic API key written"
else
    echo "⚠️  No Anthropic API key found"
fi

# Extract and write GitHub App credentials
echo "📝 Writing GitHub App credentials..."
GITHUB_APP_ID=$(echo "$SECRETS" | jq -r '.GITHUB_APP_ID // empty')
GITHUB_APP_PRIVATE_KEY=$(echo "$SECRETS" | jq -r '.GITHUB_APP_PRIVATE_KEY // empty')
GITHUB_APP_INSTALLATION_ID=$(echo "$SECRETS" | jq -r '.GITHUB_APP_INSTALLATION_ID // empty')

if [ -n "$GITHUB_APP_ID" ]; then
    cat >> "${AGENT0_DIR}/.env" << EOF

# GitHub App (from AWS Secrets Manager) — replaces static GITHUB_TOKEN
GITHUB_APP_ID=${GITHUB_APP_ID}
GITHUB_APP_PRIVATE_KEY=${GITHUB_APP_PRIVATE_KEY}
GITHUB_APP_INSTALLATION_ID=${GITHUB_APP_INSTALLATION_ID}
EOF
    echo "✅ GitHub App credentials written"
else
    echo "⚠️  No GitHub App credentials found"
fi

# Set file permissions
chmod 600 "${AGENT0_DIR}/.env"

echo ""
echo "=============================================="
echo "✅ Secrets Fetch Complete"
echo "=============================================="
echo ""
echo "Next steps:"
echo "  1. Review ${AGENT0_DIR}/.env"
echo "  2. Start services: sudo systemctl start agent0-daemon agent0-slack agent0-slack-bot2"
echo ""
