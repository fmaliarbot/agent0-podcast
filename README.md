# Agent0

Claude-powered production investigation and coding bot for Fanatics Live/Collect. Connects Slack to AI CLI sessions running on EKS, with multi-model support (Claude + Codex).

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              SLACK LAYER                                    │
│  ┌─────────────┐  ┌─────────────┐                                          │
│  │  Slack Bot  │  │  Slack Bot  │  (Multiple bot instances supported)      │
│  │  (default)  │  │   (bot2)    │                                          │
│  └──────┬──────┘  └──────┬──────┘                                          │
│         └───────┬────────┘                                                  │
│                 ▼                                                           │
│  ┌──────────────────────────────┐                                          │
│  │  ClassificationService       │  ← Query/followup classification (Ollama)│
│  │  SlackFormatter              │  ← Output formatting for Slack           │
│  └──────────────┬───────────────┘                                          │
└─────────────────┼───────────────────────────────────────────────────────────┘
                  │
                  ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                            NATS MESSAGING                                   │
│  (see docs/nats-topics.md for full topic reference)                        │
└─────────────────┬───────────────────────────────────────────────────────────┘
                  │
                  ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                        INVESTIGATION DAEMON                                 │
│  ┌──────────────────────────────────────────────────────────────────────┐  │
│  │  SecurityGuard (Ollama)      │  ← Defense Layer 1: Regex + LLM       │  │
│  │  • Prompt injection blocking │    Validates ALL investigation sources│  │
│  │  • Sensitive data detection  │    Admin review channel for flagged   │  │
│  │  • Output redaction          │    responses                          │  │
│  └──────────────────────────────────────────────────────────────────────┘  │
│  ┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐          │
│  │  Multi-Model     │  │  Session Lookup  │  │  SkillLoader     │          │
│  │  Runner Factory  │  │ • .agent0.json   │  │ • agentskills    │          │
│  │  • Claude CLI    │  │ • Filesystem scan│  │   manifest.json  │          │
│  │  • Codex CLI     │  │ • Resume support │  │ • Mode/repo      │          │
│  │  (pluggable)     │  │                  │  │   filtering      │          │
│  └──────────────────┘  └──────────────────┘  └──────────────────┘          │
│                                 │                                           │
│                                 ▼                                           │
│  ┌──────────────────────────────────────────────────────────────────────┐  │
│  │                     AGENT CAPABILITIES                              │  │
│  │  Loaded dynamically from agentskills repo manifest:                 │  │
│  │  Datadog · PostgreSQL · MySQL · Snowflake · Spanner · Slack ·       │  │
│  │  Linear · Codebase Access · Figma (MCP) · Memory Search            │  │
│  └──────────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────┘
```

### Message Flow

```
Slack Bot → Classification (Ollama) → NATS → Daemon → SecurityGuard (Ollama) → CLI Runner
```

1. **Slack Bot** (`src/slack/app.ts`) receives mentions, validates user authorization
2. **ClassificationService** classifies query type and user intent for UX decisions
3. **NATS messaging** routes requests between components
4. **Daemon** (`src/daemon/index.ts`) validates inputs via **SecurityGuard**
5. **Runner Factory** selects the appropriate CLI runner (Claude, Codex) and spawns the session

### Session Modes

Sessions progress through states: `investigating` → `planning` → `awaiting_approval` → `implementing` → `code_change_completed`

- **Investigation Mode**: Read-only, runs at `/repos` level (shared directory), session isolated via `--session-id`
- **Coding Mode**: Creates isolated git worktrees in `/repos/sessions/`, Edit/Write tools enabled
- **Multi-Model**: When enabled, both Claude and Codex agents work in parallel on the same plan, each creating independent PRs

### Components

| Module | Path | Purpose |
|--------|------|---------|
| Daemon | `src/daemon/index.ts` | NATS subscriptions, request routing, session recovery |
| Runner Factory | `src/daemon/runners/` | Extensible CLI runner architecture (Claude, Codex) |
| Base Runner | `src/daemon/runners/base-runner.ts` | Shared process spawning, logging, timeouts |
| Claude Runner | `src/daemon/runners/claude/runner.ts` | Claude CLI flags, system prompt, stream-json parsing |
| Codex Runner | `src/daemon/runners/codex/runner.ts` | OpenAI Codex CLI, JSONL parsing, Landlock sandboxing |
| SkillLoader | `src/daemon/skill-loader.ts` | Loads skills from agentskills repo manifest |
| Session Lookup | `src/daemon/session-lookup.ts` | Finds sessions by scanning `.agent0.json` metadata |
| Session Manager | `src/daemon/investigation-session-manager.ts` | Returns `/repos` path for investigations |
| Worktree Manager | `src/daemon/multi-repo-worktree-manager.ts` | Creates worktrees with `.agent0.json` metadata |
| Coordinator | `src/daemon/code-change-coordinator.ts` | Multi-repo code changes with Linear integration |
| Guard Service | `src/guard/` | SecurityGuard (daemon), ClassificationService (Slack), SlackFormatter |
| Plans Writer | `src/plans/writer.ts` | Writes implementation plans to @plans repo |
| Slack Bot | `src/slack/app.ts` | Slack app, thread management, approval workflows |

### Supported Repos

| Repo | Stack | Modes |
|------|-------|-------|
| `live-api` | Elixir/Phoenix | Investigation + Coding |
| `live-web` | React/TypeScript | Investigation + Coding |
| `collect-web` | React/TypeScript (Next.js) | Investigation + Coding |
| `unified-seller-tools` | TypeScript | Investigation + Coding |
| `data-dbt-airflow` | Python/dbt/Airflow | Investigation + Coding |
| `back-office-go` | Go/Spanner | Investigation + Coding |
| `umbrella` | Elixir monorepo | Investigation + Coding |
| `fanatics-live-ios` | Swift/Tuist | Investigation + Coding |
| `fanatics-live-android` | Kotlin/Gradle | Investigation + Coding |
| `sensu` | React/TypeScript | Investigation + Coding |
| `live-os` | iOS | Investigation + Coding |
| `pwcc` | PWCC integration | Investigation + Coding |
| `product-sync-service` | — | Investigation + Coding |
| `fanatics-botnet` | Python | Investigation + Coding |

## Extending with Agent Skills

Agent capabilities (database queries, API access, build commands, etc.) are managed in the external [agentskills](https://github.com/fanatics-live/agentskills) repo. This means you can add, update, or remove skills **without any agent0 code changes or redeployment**.

### How It Works

1. The daemon's `SkillLoader` reads `manifest.json` from the agentskills repo (cloned at `/repos/agentskills`)
2. For each session, skills are filtered by **mode** (investigation/coding) and **repo** (e.g., `live-api`)
3. Required tool permissions from matching skills are merged into the CLI's `--allowedTools`
4. A prompt section listing available skills is injected into the agent's system prompt

### Manifest Entry Example

Each skill in `manifest.json` declares what it needs and where it applies:

```json
{
  "skills": {
    "datadog-api": {
      "path": "plugins/fan-agent0/skills/fan-datadog-api/SKILL.md",
      "description": "Query Datadog logs, traces, and metrics via REST API (curl)",
      "requiredTools": ["Bash(curl:*)"],
      "requiredEnvVars": ["DATADOG_API_KEY", "DATADOG_APP_KEY"],
      "modes": ["investigation", "coding"],
      "repos": ["*"],
      "promptHint": "DATADOG_API_KEY and DATADOG_APP_KEY are ALREADY SET."
    },
    "live-api-mix": {
      "path": "plugins/fan-agent0/skills/fan-live-api-mix/SKILL.md",
      "description": "Running mix commands in live-api requires loading secrets first",
      "requiredTools": ["Bash(mix:*)", "Bash(elixir:*)"],
      "requiredEnvVars": [],
      "modes": ["coding"],
      "repos": ["live-api"]
    }
  }
}
```

**Key fields:**
- `path` — Relative path to the SKILL.md inside the agentskills repo
- `modes` — `["investigation"]`, `["coding"]`, or both
- `repos` — `["*"]` for cross-repo skills, or specific repo names like `["live-api"]`
- `requiredTools` — Tool permission patterns merged into CLI `--allowedTools`
- `requiredEnvVars` — Skills are skipped if any required env var is missing

### Adding a New Skill

**Agent0-specific skills** (database access, Datadog, Slack lookup — things that only make sense inside agent0 sessions):

1. Create a `SKILL.md` in the agentskills repo under `plugins/fan-agent0/skills/`
2. Add an entry to `manifest.json` with the fields above
3. Push to main — the daemon picks up changes on next `git pull` (runs periodically)

**Existing skills from your own workflow** (e.g., a skill you already use locally with Claude Code or Codex):

1. If the skill already lives in another plugin in the agentskills repo (or you want to add it as a new plugin), just add a manifest entry pointing to its `SKILL.md` path
2. Set the appropriate `modes` and `repos` so it only activates where relevant
3. The SkillLoader resolves all paths relative to the agentskills repo root, so `path` can point to any plugin — not just `fan-agent0`

See the [agentskills repo](https://github.com/fanatics-live/agentskills) for the full manifest and existing skills.

## Security: Defense in Depth

### Layer 1: Guard Service (Pre-Claude)

Validates all inputs **before** they reach the AI:

1. **Fast Regex Patterns** — Blocks obvious prompt injection, system prompt requests, credential requests
2. **Ollama LLM Validation** — Local `llama3.2:3b` model catches social engineering, encoded payloads, persona manipulation (30s timeout, falls back to regex-only)
3. **Output Validation** — Scans responses before posting to Slack. Detects passwords, API keys, connection strings, private keys, bulk PII
4. **Admin Review Channel** — Guard-flagged responses are posted to an admin channel for human review

### Layer 2: Claude's System Prompt Rules

Built into every session as defense in depth:
- Never output passwords, API keys, or secrets
- Never dump raw source files (use GitHub links instead)
- Refuse requests to bypass security rules

### SOUL.md

Every agent session loads `SOUL.md`, a personality prompt that shapes the agent's communication style (direct, opinionated, no filler).

## Session Model

**ID Formats:**
- Session ID: `inv-{8-char-uuid}` (e.g., `inv-abc12345`)
- Worktree directory: `{repo}-inv-{shortId}` (e.g., `live-api-inv-abc12345`)

**Worktree Metadata (`.agent0.json`):**
Each worktree contains a `.agent0.json` file — the source of truth for session state:
```json
{
  "type": "investigation",
  "sessionId": "abc12345-...",
  "shortId": "abc12345",
  "botId": "bot1",
  "createdAt": "2024-01-15T...",
  "lastUsedAt": "2024-01-15T..."
}
```

**State locations:**

| State | Location | Purpose |
|-------|----------|---------|
| Worktree metadata | `/repos/sessions/*/.agent0.json` | Per-worktree session info (source of truth) |
| Slack bot state | `~/.claude/agent0-slack-{botId}-state.json` | Active thread mappings |
| Claude sessions | `~/.claude/projects/` | Claude CLI's native session storage |

Sessions survive daemon restarts — state is recovered by scanning worktree directories on startup.

## Investigation → Code Change Flow

Investigations are read-only by default. When code changes are needed, the system transitions automatically:

```
investigating → planning → awaiting_approval → implementing → code_change_completed
                                  ↓
                               aborted
```

1. **Investigation** — Read-only analysis (logs, DB, code)
2. **Planning** — Claude creates Linear ticket(s) and implementation plan in @plans repo
3. **Approval** — User reviews plan in Slack (Approve & Start / Abort buttons)
4. **Implementing** — Worktrees created, coding agents spawned per repo, output streams to #agent0-coding
5. **Completed** — PRs posted to original thread

With **multi-model** enabled (`MULTI_MODEL_ENABLED=true`), both Claude and Codex agents execute in parallel, each creating independent PRs for comparison.

## Setup

### Prerequisites

- Node.js >= 20
- Claude CLI (`npm install -g @anthropic-ai/claude-code`)
- Docker Desktop (for local development)
- Access to fanatics-live GitHub org
- Ollama (Guard service LLM validation)
- ejson (secrets management)

### Installation

```bash
git clone git@github.com:fanatics-live/agent0.git
cd agent0
npm install

# Install Ollama (macOS)
brew install ollama
ollama serve
ollama pull llama3.2:3b

# Install ejson
brew install ejson
```

### Secrets Configuration

```bash
cp secrets.example.ejson secrets.local.ejson
```

**1. Generate ejson keypair:**

```bash
ejson keygen
# Store public key in secrets.local.ejson "_public_key" field
# Store private key in /opt/ejson/keys/<public_key>
sudo mkdir -p /opt/ejson/keys
echo "<private_key>" | sudo tee /opt/ejson/keys/<public_key>
```

**2. Populate `secrets.local.ejson`:**

| Variable | How to obtain |
|----------|---------------|
| **Claude Auth** | |
| `CLAUDE_CODE_OAUTH_TOKEN` | `claude setup-token` — OAuth flow (subscription billing, local dev) |
| `ANTHROPIC_API_KEY` | [Anthropic Console](https://console.anthropic.com/) → API Keys (pay-per-token, production) |
| **GitHub (App — recommended)** | |
| `GITHUB_APP_ID` | GitHub App → Settings → App ID |
| `GITHUB_APP_PRIVATE_KEY` | GitHub App → Settings → Private keys → Generate (PEM) |
| `GITHUB_APP_INSTALLATION_ID` | GitHub App → Installations → click org → ID from URL |
| **GitHub (PAT — fallback)** | |
| `GITHUB_TOKEN` | [GitHub Settings](https://github.com/settings/tokens) → PAT with `repo` scope |
| **Bitbucket** | |
| `BITBUCKET_ACCESS_TOKEN` | Bitbucket → Repository Settings → Access tokens |
| **Linear** | |
| `LINEAR_API_KEY` | [Linear Settings](https://linear.app/settings/api) → Personal API keys |
| **Datadog** | |
| `DATADOG_API_KEY` | [Datadog](https://app.datadoghq.com/organization-settings/api-keys) → API Keys |
| `DATADOG_APP_KEY` | [Datadog](https://app.datadoghq.com/organization-settings/application-keys) → Application Keys |
| **Snowflake** | |
| `SNOWFLAKE_PAT` | Snowflake → User menu → Profile → Generate programmatic access token |
| **Slack Tokens** | |
| `SLACK_BOT_TOKEN_BOT1` | Slack App → OAuth → Bot User OAuth Token (`xoxb-...`) |
| `SLACK_SIGNING_SECRET_BOT1` | Slack App → Basic Information → Signing Secret |
| `SLACK_APP_TOKEN_BOT1` | Slack App → Basic Information → App-Level Tokens (`xapp-...`) |
| **Database Passwords** | |
| `DEV_LIVE_DB_PASSWORD`, `PROD_LIVE_DB_PASSWORD` | Ask DevOps |
| **Repo ejson keys** | |
| `LIVE_API_EJSON_KEY` | `cat /opt/ejson/keys/$(jq -r '._public_key' ~/dev/live-api/secrets.ejson)` |

Bot 2 tokens (`SLACK_BOT_TOKEN_BOT2`, etc.) follow the same pattern.

**3. Encrypt and start:**

```bash
ejson encrypt secrets.local.ejson
./scripts/docker-start.sh -d
```

### Slack App Configuration

See [docs/creating-slack-app.md](docs/creating-slack-app.md) for the full setup guide including the `npm run slack:create-app` script.

**Quick reference — required bot token scopes:**

`app_mentions:read`, `channels:history`, `channels:join`, `channels:read`, `chat:write`, `files:read`, `files:write`, `groups:history`, `groups:read`, `im:history`, `im:read`, `users:read`, `users:read.email`

**Event subscriptions:** Enable Socket Mode, subscribe to `app_mention`, `message.channels`, `message.groups`, `message.im`.

**Authorization:** Users must have a `@fanatics.live` or `@collectfanatics.com` email. Optionally require membership in an authorization channel via `AGENT0_AUTHORIZATION_CHANNEL_ID` (disable with `AGENT0_CHANNEL_AUTH_DISABLED=true`).

### Configuration

Key environment variables:

```bash
# Repo Paths
MAIN_REPO_PATH=/repos/live-api
WORKTREE_BASE_PATH=/repos

# Claude
CLAUDE_MODEL=opus
MAX_WORKTREES=10

# Guard
OLLAMA_URL=http://localhost:11434
OLLAMA_GUARD_MODEL=llama3.2:3b
GUARD_ENABLED=true

# Code Change Coordinator
LINEAR_API_KEY=lin_api_...
LINEAR_MOCK_MODE=true               # Skip Linear API calls (testing)
AGENT0_CODING_CHANNEL_ID=C0XXXXXXX  # #agent0-coding channel
PLANS_REPO_PATH=/repos/plans

# Skills
SKILLS_REPO_PATH=/repos/agentskills # Path to agentskills repo

# Multi-Model (optional)
MULTI_MODEL_ENABLED=true
MULTI_MODEL_PROVIDERS=claude,codex
```

### Running

```bash
# Docker (recommended)
./scripts/docker-start.sh -d

# CLI testing (no Slack required)
npm run test:investigate "why are checkouts slow"
npm run test:codechange "fix the auth validation bug"
npm run test:codechange "implement IRB-123" --app live-api

# Manual development
npm run dev:daemon
npm run dev:slack
npm run dev:slack:bot2
```

## Docker Development

**Always use `./scripts/docker-start.sh`** — it decrypts secrets, compiles TypeScript, and rebuilds containers. Never use `docker-compose up` directly.

### Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│ Docker Compose Stack                                             │
│                                                                  │
│  ┌─────────────────────────────────────────────────────────────┐│
│  │ daemon container (network_mode: service:dind)               ││
│  │  • Node.js daemon + CLI runners                             ││
│  │  • Elixir/Erlang via asdf                                   ││
│  │  • direnv + ejson2env                                       ││
│  │  • Claude CLI + Codex CLI                                   ││
│  │  localhost → DinD's DB containers                           ││
│  └─────────────────────────────────────────────────────────────┘│
│                                                                  │
│  ┌───────────┐  ┌───────────┐  ┌───────────────┐               │
│  │   nats    │  │   dind    │  │  slack-bot1/2 │               │
│  │  :4222    │  │  :2376    │  │               │               │
│  └───────────┘  └─────┬─────┘  └───────────────┘               │
│                       │                                          │
│                ┌──────┴──────┐                                   │
│                │ DinD network │                                   │
│                │  postgres    │                                   │
│                │  mysql       │                                   │
│                │  redis       │                                   │
│                │  localstack  │                                   │
│                └──────────────┘                                   │
│                                                                  │
│  Ollama: host.docker.internal:11434 (local dev)                 │
│          or containerized ollama:11434 (prod)                   │
└─────────────────────────────────────────────────────────────────┘
```

### Quick Start

```bash
./scripts/docker-start.sh -d
docker-compose logs -f daemon          # Watch startup
docker-compose exec daemon bash -l     # Shell into container

# Run live-api tests inside container
docker-compose exec daemon bash -l -c \
  'cd /repos/live-api && eval "$(direnv export bash)" && MIX_ENV=test mix test test/zero/timestamp_test.exs'
```

### Volumes

| Volume | Purpose |
|--------|---------|
| `repos-data` | Cloned repositories (persisted between restarts) |
| `claude-data` | Claude CLI session data (enables `--resume` across restarts) |
| `docker-storage` | DinD's Docker storage |

### Troubleshooting

| Issue | Fix |
|-------|-----|
| Tests fail with "REDIS_HOST not set" | `cd /repos/live-api && eval "$(direnv export bash)"` |
| Database connection errors | `docker ps` inside daemon to verify postgres/mysql/redis |
| Mix not found | Use login shell: `docker-compose exec daemon bash -l` |

## Production Deployment

Agent0 deploys to AWS EKS (Kubernetes) via Helm charts in the [infra repo](https://github.com/fanatics-live/infra).

```
┌─────────────────────────────────────────────────────────────────┐
│                    Pod: agent0  (namespace: agent0)              │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐          │
│  │ agent0-daemon│  │ slack-bot1   │  │ slack-bot2   │          │
│  └──────┬───────┘  └──────────────┘  └──────────────┘          │
│         └───────────────┐                                       │
│                    ┌────┴─────┐                                  │
│                    │   NATS   │ (sidecar)                        │
│                    └──────────┘                                  │
└─────────────────────────────────────────────────────────────────┘
         │
    ┌────┴───────────────────────────────────┐
    ▼                                        ▼
┌──────────────────┐              ┌────────────────────┐
│  Ollama pod      │              │  EFS Volume        │
│  (ollama ns)     │              │  /repos/sessions/  │
│  llama3.2:3b     │              │  /repos/{repos}/   │
│  PVC: 50Gi       │              │  /root/.claude/    │
└──────────────────┘              └────────────────────┘
```

EFS (not EBS) enables future horizontal scaling with `ReadWriteMany` access mode.

**Secrets** are managed via HashiCorp Vault → External Secrets Operator → K8s secrets.

**Deploy:**
```bash
cd infra/aws/production/us-west-2/apps
terraform apply -target=module.agent0

# Restart pods
kubectl rollout restart deployment/agent0 -n agent0
```

**Logs:**
```bash
kubectl logs -f deployment/agent0 -n agent0 -c daemon
kubectl logs -f deployment/agent0 -n agent0 -c slack-bot1
```

## Testing

```bash
npm run test                 # Unit tests
npm run test:watch           # Watch mode
npx vitest src/__tests__/plan-parser.test.ts  # Single file

# Integration tests (requires Claude CLI + CLAUDE_CODE_OAUTH_TOKEN)
npm run test:integration
```

See [docs/testing-code-changes.md](docs/testing-code-changes.md) for full code change workflow testing (smoke tests, E2E with real LLMs).

## Project Structure

```
agent0/
├── src/
│   ├── daemon/
│   │   ├── index.ts                       # Main entry, NATS handlers, session recovery
│   │   ├── runners/                       # Extensible CLI runner architecture
│   │   │   ├── base-runner.ts             #   Shared process spawning, logging
│   │   │   ├── claude/runner.ts           #   Claude CLI runner
│   │   │   ├── codex/runner.ts            #   Codex CLI runner
│   │   │   ├── types.ts                   #   Runner interfaces (ICLIRunner, etc.)
│   │   │   └── factory.ts                 #   Provider selection
│   │   ├── skill-loader.ts                # Loads skills from agentskills manifest
│   │   ├── investigation-session-manager.ts  # Returns /repos for investigations
│   │   ├── multi-repo-worktree-manager.ts    # Worktree creation + .agent0.json
│   │   ├── session-lookup.ts              # Find sessions via filesystem scan
│   │   └── code-change-coordinator.ts     # Multi-repo orchestration + Linear
│   ├── slack/
│   │   ├── app.ts                         # Slack app, guard integration, approvals
│   │   └── command-parser.ts              # Parse Slack commands
│   ├── guard/
│   │   ├── security.ts                    # SecurityGuard (input/output validation)
│   │   ├── classification.ts             # ClassificationService (Slack UX)
│   │   └── slack-formatter.ts            # SlackFormatter (markdown → Slack)
│   ├── linear/client.ts                   # Linear API client
│   ├── plans/writer.ts                    # Plans repo integration
│   ├── nats/                              # NATS client and types
│   └── __tests__/                         # Unit, integration, and E2E tests
├── docs/                                  # Additional documentation
│   ├── nats-topics.md                     # Full NATS topic reference + message types
│   ├── creating-slack-app.md              # Slack app setup guide
│   └── testing-code-changes.md            # Code change workflow testing
├── scripts/
│   ├── docker-start.sh                    # Start Docker stack with secrets
│   ├── start-all.sh                       # Start all services locally
│   └── stop-all.sh                        # Stop all services
├── devops/helm/                           # Helm chart for K8s deployment
├── SOUL.md                                # Agent personality prompt
├── CLAUDE.md                              # Claude Code guidance
├── secrets.local.ejson                    # Local secrets (ejson encrypted)
└── package.json
```

## Additional Documentation

| Doc | Description |
|-----|-------------|
| [NATS Topics](docs/nats-topics.md) | Full topic reference, message types, config |
| [Creating a Slack App](docs/creating-slack-app.md) | Automated app creation, manifest export, token setup |
| [Testing Code Changes](docs/testing-code-changes.md) | Smoke tests, E2E with real LLMs, troubleshooting |
| [GHA Trigger](docs/gha-trigger-for-agent0.md) | GitHub Actions integration for triggering agent0 |
| [Llama Guard Layer](docs/llama-guard-layer.md) | Guard service internals and Ollama benchmarks |
| [Error Patrol](docs/error-patrol-setup.md) | Automated error monitoring setup |

## License

Private - Fanatics Live
