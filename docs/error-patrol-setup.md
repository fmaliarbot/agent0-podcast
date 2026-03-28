# Error Patrol Setup Guide

This guide walks you through adding the Agent0 Error Patrol to a repository. The patrol automatically discovers production errors from Datadog, investigates them with Claude, and creates PRs with fixes.

## Prerequisites

- Access to the `fanatics-live/agent0` repository
- Datadog API and Application keys with error tracking read access
- Anthropic API key
- Branch protection with required reviews (for auto-merge to work)

## Step 1: Add Secrets

The following secrets must be available to the calling repository (typically at the organization level):

| Secret | Description |
|--------|-------------|
| `DATADOG_API_KEY` | Datadog API key |
| `DATADOG_APP_KEY` | Datadog Application key |
| `ANTHROPIC_API_KEY` | Anthropic API key for Claude |
| `AGENT0_APP_ID` | GitHub App ID (see below) |
| `AGENT0_APP_PRIVATE_KEY` | GitHub App private key in PEM format (see below) |
| `LINEAR_API_KEY` | Linear API key for ticket management |

### GitHub App Setup

The workflow uses a **GitHub App** instead of a static PAT for authentication. This provides:
1. **Cross-repo checkout**: The App is installed on the org so it can access `fanatics-live/agent0` and the calling repo
2. **CI triggering**: App-generated tokens [trigger subsequent workflows](https://docs.github.com/en/actions/using-workflows/triggering-a-workflow#triggering-a-workflow-from-a-workflow), unlike the default `GITHUB_TOKEN`
3. **Short-lived tokens**: Installation tokens expire after 1 hour (vs PATs which can be long-lived)
4. **Scoped permissions**: Only the permissions the App needs, not full repo access

**Required GitHub App permissions** ([docs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app)):
- **Contents**: Read & Write (git clone/push, branch management)
- **Pull requests**: Read & Write (create, view, merge, edit, close PRs)
- **Issues**: Read & Write (labels, comments)
- **Metadata**: Read (always required)

**Setup steps:**
1. Create a GitHub App in your org (Settings → Developer settings → GitHub Apps → New)
2. Grant the permissions listed above
3. Install the App on the `fanatics-live` organization
4. Generate a private key (PEM) from the App settings page
5. Store `AGENT0_APP_ID` (the App's numeric ID) and `AGENT0_APP_PRIVATE_KEY` (the PEM contents) as org secrets

If these are set as organization secrets, use `secrets: inherit` in the caller workflow.

## Step 2: Create the Caller Workflow

Create `.github/workflows/agent0-error-patrol.yml` in your repository:

```yaml
name: Agent0 Error Patrol
on:
  schedule:
    - cron: '0 */6 * * *'          # Every 6 hours
  workflow_dispatch: {}              # Manual trigger
  pull_request_review:
    types: [submitted]               # Respond to review comments
  pull_request:
    types: [closed]                  # Learn from merged PRs

jobs:
  investigate:
    # Only run for agent0 PRs on review/merge events
    if: >
      github.event_name == 'schedule' ||
      github.event_name == 'workflow_dispatch' ||
      contains(github.event.pull_request.labels.*.name, 'agent0-error')
    uses: fanatics-live/agent0/.github/workflows/error-investigator.yml@main
    with:
      datadog_service: 'YOUR_SERVICE_NAME'
      datadog_sources: 'error_tracking'
      setup_commands: 'YOUR_SETUP_COMMANDS'
    secrets: inherit
```

### Required Customization

| Input | What to Set |
|-------|-------------|
| `datadog_service` | Your Datadog service name (e.g., `live-api`, `live-web`, `back-office-go`) |
| `datadog_sources` | Comma-separated: `error_tracking` (default), `apm_traces` (if APM is configured) |
| `setup_commands` | Shell commands to install your build environment |

### Setup Commands Examples

**Elixir/Phoenix (live-api):**
```yaml
setup_commands: |
  sudo apt-get install -y erlang elixir
  mix local.hex --force && mix local.rebar --force
```

**Node.js/pnpm (live-web):**
```yaml
setup_commands: 'npm install -g pnpm && pnpm install'
```

**Go (back-office-go):**
```yaml
setup_commands: 'go mod download'
```

## Step 3: Configure Branch Protection

For auto-merge to work, ensure your default branch has:

1. **Required reviews**: At least 1 approval required
2. **Allow auto-merge**: Enabled in repository settings
3. **Status checks**: Any required CI checks are configured

The patrol enables `gh pr merge --auto --squash` on every PR it creates. Once a human (or Greptile) approves, the PR auto-merges.

## Step 4: Linear Integration

Error Patrol requires Linear for ticket tracking and branch naming:

- **Every investigation** creates a Linear ticket in the specified team
- **Branch names** follow the convention `agent0/{ticket-id}-{kebab-description}` (e.g., `agent0/rob-456-fix-stream-io-error`)
- **Fix PRs** move the ticket to "In Review"
- **Blocked errors** (where the agent can't fix) update the ticket with findings and move it to "In Review"
- **After review comments are addressed**, the ticket moves to "Human Gate" for human approval

### Setup

1. **Add the `LINEAR_API_KEY` secret** to your organization or repository secrets
2. **Add `linear_team_key`** to your caller workflow:

```yaml
jobs:
  investigate:
    uses: fanatics-live/agent0/.github/workflows/error-investigator.yml@main
    with:
      datadog_service: 'live-api'
      linear_team_key: 'ROB'    # Your Linear team key
    secrets: inherit
```

### Required Linear Workflow States

Your Linear team must have these workflow states configured:
- **In Review** — used when a PR is created or the agent is blocked
- **Human Gate** — used when all review comments are addressed and the PR is ready for human approval

### Deduplication

Error Patrol searches Linear tickets for existing investigations of the same error fingerprint, so repos with GitHub Issues disabled are fully supported.

## Step 5: Optional Configuration

### Error Ignore List

Create `.agent0-ignore` in your repo root to skip known/expected errors:

```
# Known rate-limit errors from vendor
fingerprint:abc123def456

# Expected timeout errors during deployments
pattern:*timeout*

# Deprecation warnings we're tracking separately
pattern:*DeprecationWarning*
```

Supported formats:
- `fingerprint:<value>` - Skip exact Datadog error fingerprint
- `pattern:<glob>` - Skip errors matching title or message pattern (case-insensitive)
- Lines starting with `#` are comments
- Blank lines are ignored

### Workflow Inputs Reference

| Input | Default | Description |
|-------|---------|-------------|
| `datadog_service` | (required) | Datadog service name |
| `datadog_sources` | `error_tracking` | Comma-separated sources |
| `datadog_tags` | `''` | Additional Datadog tags |
| `datadog_site` | `datadoghq.com` | Datadog site (e.g. `datadoghq.eu`, `us5.datadoghq.com`) |
| `max_errors` | `1` | Max errors per cron run |
| `max_budget_per_error` | `5` | Max USD per investigation |
| `max_budget_per_run` | `10` | Max total USD per cron run |
| `max_review_rounds` | `5` | Max revision rounds before human handoff |
| `time_window_hours` | `24` | Datadog lookback window |
| `claude_model` | `opus` | Claude model |
| `setup_commands` | `''` | Build environment setup |
| `linear_team_key` | `ROB` | Linear team key for ticket management |

## How It Works

### Error Discovery (Cron)

Every 6 hours (configurable):
1. Fetches errors from Datadog for your service
2. Filters out ignored/resolved errors
3. Deduplicates against existing agent0 PRs and Linear tickets
4. Creates a Linear ticket for each new error
5. Investigates each error with Claude
6. Creates a PR (with fix) or updates the Linear ticket with findings (if blocked)
7. Moves Linear ticket to "In Review"
8. Posts a cost report comment on each PR

### Review Response (Event-Driven)

When a reviewer submits feedback on an agent0 PR:
1. Fetches the review comments
2. Starts a fresh Claude session with the review context
3. Makes the requested changes
4. Pushes to the same branch
5. Updates the cost report
6. Moves the associated Linear ticket to "Human Gate" (ready for human approval)

### Feedback Learning (Post-Merge)

When an agent0 PR is merged:
1. Fetches all review comments from the PR
2. Filters for actionable feedback (human, non-trivial, acted upon)
3. Distills into one-liner patterns via Haiku
4. Merges with existing learnings in `.agent0-fixer-learnings.md`
5. Commits to the default branch

These learnings are automatically included in future investigations.

## Monitoring

### Cost Tracking

Every agent0 PR gets a sticky cost comment showing:
- Per-interaction cost breakdown (investigation, revisions)
- Cumulative totals (cost, tokens, turns, duration)
- Model usage breakdown

### GitHub Actions Job Summary

Each workflow run writes a summary to the Actions tab with cost details.

### Labels

- `agent0-error` - Applied to all agent0 PRs for deduplication and filtering

## Troubleshooting

### No errors being found

- Check that `datadog_service` matches your Datadog service name exactly
- Verify Datadog API/App keys have read access to Error Tracking
- Check the Actions log for API response details (enable debug mode with `AGENT0_DEBUG=true`)

### CI not running on agent-created PRs

- **Most likely cause**: The GitHub App credentials are not set, or the calling repo's workflow is using the default `GITHUB_TOKEN` for git operations. Events created by `GITHUB_TOKEN` never trigger other workflows. Ensure `AGENT0_APP_ID` and `AGENT0_APP_PRIVATE_KEY` secrets are configured and the App is installed on the org.
- Check the Actions tab — if checks show "Waiting for status to be reported" indefinitely, this is the issue.

### Auto-merge not working

- Ensure branch protection requires reviews and allows auto-merge
- Check that required status checks are passing
- Verify the GitHub App has `Contents: Write` and `Pull requests: Write` permissions on the target repo

### Review responses not triggering

- Ensure the PR has the `agent0-error` label
- Check the `if:` condition in the caller workflow
- Verify `max_review_rounds` hasn't been exceeded (check cost comment)

### Session anchor deleted

If someone deletes the session anchor comment, the agent will start a fresh session on the next review round. This costs more tokens but works correctly. A warning will be logged.
