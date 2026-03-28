# NATS Topics & Message Types

Agent0 uses [NATS](https://nats.io/) as its message transport between the Slack bot(s) and the daemon.

## Topic Reference

### Daemon Lifecycle

| Topic | Direction | Description |
|-------|-----------|-------------|
| `agent0.daemon.ready` | Daemon → Slack | Heartbeat (every 30s). Slack marks daemon as down after 60s without heartbeat |

### Investigation

| Topic | Direction | Description |
|-------|-----------|-------------|
| `agent0.investigation.request` | Slack → Daemon | New investigation request |
| `agent0.investigation.{id}.response` | Daemon → Slack | Streaming response chunks |
| `agent0.investigation.{id}.complete` | Daemon → Slack | Investigation finished |
| `agent0.investigation.{id}.followup` | Slack → Daemon | Follow-up in same session |

### Unified Session (investigations + child agents)

| Topic | Direction | Description |
|-------|-----------|-------------|
| `agent0.session.lookup` | Slack → Daemon | Query session by threadTs, sessionId, etc. |
| `agent0.session.{id}.followup` | Slack → Daemon | Follow-up for any session type |
| `agent0.session.{id}.response` | Daemon → Slack | Streaming response for any session |

### Code Changes

| Topic | Direction | Description |
|-------|-----------|-------------|
| `agent0.codechange.request` | CLI/Slack → Daemon | New code change request |
| `agent0.codechange.{id}.coordinator` | Daemon → CLI/Slack | Coordinator status updates |
| `agent0.codechange.{id}.approval` | CLI/Slack → Daemon | User approval/rejection |
| `agent0.codechange.{id}.{repo}` | Slack → Daemon | Child agent follow-up (type: `user_message`) |
| `agent0.codechange.{id}.{repo}.response` | Daemon → Slack | Coding agent streaming output |

### Replay (Debugging)

| Topic | Direction | Description |
|-------|-----------|-------------|
| `agent0.replay.request` | CLI → Daemon | Replay a session for debugging |
| `agent0.replay.{id}.response` | Daemon → CLI | Replay output |

### Botnet Bridge

| Topic | Direction | Description |
|-------|-----------|-------------|
| `agent0.botnet.request` | Slack → Daemon | Relay command to botnet |
| `agent0.botnet.{id}.response` | Daemon → Slack | Botnet response |

## Message Types

All TypeScript interfaces live in `src/nats/types.ts`.

### InvestigationRequest

```typescript
{
  id: string;                    // UUID
  botId: string;                 // Bot instance identifier
  slackUserId: string;
  slackUserName: string;
  slackChannel: string;
  slackThreadTs: string;
  app: AppContext;               // 'live-api' | 'live-web' | ... | 'all'
  prompt: string;
  createdAt: string;             // ISO timestamp
  context?: {
    streamId?: string;
    orderId?: string;
    userId?: string;
    userEmail?: string;
    errorMessage?: string;
    timeRange?: string;
    prNumber?: string;
    datadogQuery?: string;
    additionalInfo?: string;
  };
}
```

### InvestigationResponseChunk

```typescript
{
  id: string;                    // Investigation ID
  botId: string;
  chunk: string;                 // Response text chunk
  chunkType?: 'text' | 'status' | 'error';
  chunkIndex: number;
  isComplete: boolean;
  worktreePath?: string;         // For follow-ups
  timestamp: string;
}
```

### InvestigationComplete

```typescript
{
  id: string;
  botId: string;
  success: boolean;
  summary?: string;
  error?: string;
  duration: number;              // ms
  worktreePath: string;
  timestamp: string;
}
```

## Configuration

```bash
NATS_URL=nats://localhost:4222       # Connection URL
NATS_CREDENTIALS=/path/to/creds     # Optional credentials file (for NATS cloud)
```

The NATS client (`src/nats/client.ts`) reconnects automatically on disconnect.
