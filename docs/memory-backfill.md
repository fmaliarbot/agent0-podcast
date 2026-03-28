# Memory Backfill

How to run the memory backfill to ingest historical Slack channels into the agent0-memory repository.

## Prerequisites

1. **Secrets**: Decrypt `secrets.local.ejson` to get the required tokens
2. **Bot2 token**: Use `SLACK_BOT_TOKEN_BOT2` (has `channels:read` scope, bot1 doesn't)
3. **Claude OAuth token**: Use `CLAUDE_CODE_OAUTH_TOKEN` for the CLI runner
4. **Memory repo**: Clone `agent0-memory` repo locally

## Quick Start

```bash
# Load secrets
eval "$(ejson decrypt secrets.local.ejson | jq -r 'to_entries | .[] | "export \(.key)=\(.value | @sh)"')"

# Run backfill (writes to agent0-memory repo)
SLACK_BOT_TOKEN="$SLACK_BOT_TOKEN_BOT2" \
MEMORY_PATH=/Users/mleung/dev/agent0-memory \
SUMMARIZER_MODEL=sonnet \
npx ts-node src/memory/cli/full-backfill.ts --join
```

## CLI Scripts

| Script | Description |
|--------|-------------|
| `full-backfill.ts` | Recommended - processes all channels in one pass |
| `streaming-backfill.ts` | Time-based chunking with tick intervals |
| `backfill.ts` | Legacy backfill (incident channels only) |

## Options

| Flag | Description |
|------|-------------|
| `--dry-run` | Discover channels but don't ingest |
| `--join` | Auto-join channels the bot isn't in |
| `--channel <name>` | Backfill specific channel(s), comma-separated |
| `--since <date>` | Only messages after this date (ISO format) |
| `--include <pattern>` | Channel patterns to include (overrides config) |
| `--batch` | Process all messages in one tick (streaming-backfill only) |
| `--no-git` | Disable git sync (for testing) |

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `SLACK_BOT_TOKEN` | Yes | Slack bot token (use BOT2 for proper scopes) |
| `CLAUDE_CODE_OAUTH_TOKEN` | Yes | Claude OAuth token for CLI runner |
| `MEMORY_PATH` | No | Output directory (default: `/memory`) |
| `SUMMARIZER_MODEL` | No | Model for summarization (`sonnet` recommended, `haiku` for speed) |
| `SUMMARIZER_PROVIDER` | No | CLI provider (default: `claude`) |
| `CLAUDE_PATH` | No | Path to Claude CLI (default: `/opt/homebrew/bin/claude`) |
| `MEMORY_GIT_ENABLED` | No | Enable git commit/push after each channel (default: `true`) |

## Output Structure

Backfill creates the following structure in `MEMORY_PATH`:

```
slack/
├── incidents/              # Incident channel summaries (one per channel)
│   └── inc-checkout-jan15.md
├── channels/               # Non-incident thread summaries
│   └── help-liveoperations/
│       └── 20240417-1030-p2c1-dialog-bug.md
├── conversations/          # Non-threaded conversation summaries
│   └── platform_team/
│       └── 20240415-0900-deployment-discussion.md
├── raw/                    # Raw JSON data with per-message Slack links
│   ├── incidents/
│   ├── channels/
│   └── conversations/
├── backfill-state.json     # State tracking for incremental runs
└── ingester-state.json     # Streaming ingester state
```

## Memory File Format

Each memory file has YAML frontmatter with metadata:

```markdown
---
type: thread
channel: help-liveoperations
channel_id: C05P62VGZDM
thread_ts: "1713398451.699789"
slack_link: https://slack.com/archives/C05P62VGZDM/p1713398451699789
raw_file: slack/raw/channels/help-liveoperations/1713398451.699789.json
started: 2024-04-18T00:00:51.699Z
updated: 2024-04-18T03:02:00.341Z
message_count: 3
category: debugging
key_people:
  - name: "Juan Ibarra"
    user_id: "U05F8KG3VB2"
---

# Title

## Summary
...
```

## Model Selection

- **Sonnet** (`SUMMARIZER_MODEL=sonnet`): Recommended for production backfills. Better at filtering low-value content and generating quality summaries.
- **Haiku** (`SUMMARIZER_MODEL=haiku`): Faster and cheaper, but may not filter low-value content as well.

## GitSync

When `MEMORY_GIT_ENABLED=true` (default), the backfill automatically commits and pushes after each channel is processed. This ensures:

- Progress is saved incrementally
- Memories are immediately available in the agent0-memory repo
- You can resume if interrupted

To disable: `MEMORY_GIT_ENABLED=false`

## Clear and Re-run

```bash
# Clear previous backfill output (in agent0-memory repo)
cd /path/to/agent0-memory
rm -rf slack/incidents/* slack/channels/* slack/conversations/* slack/raw/*
rm -f slack/backfill-state.json slack/ingester-state.json

# Re-run
SLACK_BOT_TOKEN="$SLACK_BOT_TOKEN_BOT2" \
MEMORY_PATH=/path/to/agent0-memory \
SUMMARIZER_MODEL=sonnet \
npx ts-node src/memory/cli/full-backfill.ts --join
```

## Tokens

- **BOT1** (`SLACK_BOT_TOKEN_BOT1`): Missing `channels:read` scope - won't work for backfill
- **BOT2** (`SLACK_BOT_TOKEN_BOT2`): Has required scopes - use this one

## Troubleshooting

### `missing_scope` error
Use BOT2 token, not BOT1.

### `is_archived` errors
Normal - archived channels can't be joined. The backfill will skip them.

### Rate limiting
The backfill has built-in rate limiting (1.2s between API calls). If you see rate limit warnings, it will auto-retry.

### `CLI exited with code 127` or `No such file or directory`
The Claude CLI path isn't found. Set `CLAUDE_PATH` explicitly:
```bash
CLAUDE_PATH=$(which claude) npx ts-node src/memory/cli/full-backfill.ts --join
```

### Empty summaries not being discarded
Use Sonnet model instead of Haiku - it better follows the SKIP instructions for low-value content.

### Local vs Docker differences
The backfill uses the Claude CLI for summarization. When running locally:
- Ensure Claude CLI is installed: `npm install -g @anthropic-ai/claude-code`
- Set `CLAUDE_PATH` if not in default location
- Don't upgrade Claude CLI while backfill is running

In Docker, the CLI path is fixed and environment is consistent.
