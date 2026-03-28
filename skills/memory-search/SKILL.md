# Memory Search

Search past incidents and investigations from the agent0 memory index. **You choose the search terms.**

## When to use

- User asks about past outages, incidents, or "have we seen this before?"
- You need contacts or context from a previous investigation.
- The pre-loaded memory context wasn't enough or wasn't relevant.
- You want to search for different angles on the issue.

## How to call

```bash
memory-search "TERM"
```

Search **ONE keyword at a time**. Extract 3-5 key terms from the question, then search each individually. Single terms work best with BM25 — do NOT pass multi-word queries or full sentences.

## Output

Single JSON line:
- `memoryContext` — full memory files with frontmatter (slack_link, channel_id, people_involved) and complete summary (null if no results)
- `resultCount` — number of matches
- `durationMs` — search time

Each result includes the **full memory file** — frontmatter with metadata (slack_link, people_involved with roles/contributions) and the complete incident summary. Use this to cite Slack threads, identify who to contact, and understand the full context.

## Search Strategy

Extract key terms and search each one separately. Each search returns up to 5 results in ~200ms, so run them all — more searches = better coverage.

```bash
# Example for "users can't bid after websocket reconnect on iOS":
memory-search "websocket"    # finds websocket-related incidents
memory-search "bidding"      # finds bidding-related incidents
memory-search "reconnect"    # finds reconnection issues
memory-search "iOS"          # finds iOS-specific incidents
```

Combine results across all searches. Deduplicate and use the most relevant incidents in your answer.

```bash
# Example for "checkout is slow, redis timeouts":
memory-search "checkout"
memory-search "redis"
memory-search "timeout"
memory-search "slow"
```

---

# Read Raw Slack Chat

Fetch the full raw Slack conversation for a specific incident or thread. Use this to dig deeper into an incident you found via `memory-search`.

## When to use

- The memory summary mentions a fix or finding and you want the exact messages
- You need to see who specifically said what, with timestamps
- You want to trace the investigation timeline in detail
- Do NOT use this for every result — only when you need to dig deeper

## How to call

Look for the `raw_file:` field in the memory result frontmatter, then:

```bash
memory-read-raw "slack/raw/incidents/incident-name.json"
```

## Output

Full JSON chat log with:
- `channel_id`, `channel_name`, `slack_link` — channel metadata
- `messages[]` — every message with `ts`, `user`, `text`, and per-message `slack_link`

## Example

Memory search returns an incident with frontmatter:
```yaml
raw_file: slack/raw/incidents/incident-2025-12-09-wethehobby-gmv-loss.json
```

To read the full chat:
```bash
memory-read-raw "slack/raw/incidents/incident-2025-12-09-wethehobby-gmv-loss.json"
```
