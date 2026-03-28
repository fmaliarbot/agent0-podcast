#!/bin/bash
#
# Shared functions and setup routines used by both:
#   - docker-init.sh   (K8s init container)
#   - docker-entrypoint.sh (daemon container / local docker-compose)
#

INIT_MARKER="/repos/.init-complete"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# In Docker, docker-common.sh lives at / but scripts are at /app/scripts
if [ ! -d "${SCRIPT_DIR}/scripts" ] && [ -d "/app/scripts" ]; then
    SCRIPT_DIR="/app"
fi

# Canonical list of GitHub repos to clone — override via env to reduce scope
GITHUB_REPOS="${GITHUB_REPOS:-live-api live-web live-os back-office-go product-sync-service collect-web unified-seller-tools data-dbt-airflow umbrella fanatics-live-ios fanatics-live-android sensu fanatics-botnet agentskills plans infra agent0}"

# ── GitHub App token generation ───────────────────────────────────────────────

generate_github_app_token() {
    if [ -n "$GITHUB_TOKEN" ]; then
        return
    fi

    if [ -z "${GITHUB_APP_ID:-}" ] || [ -z "${GITHUB_APP_PRIVATE_KEY:-}" ] || [ -z "${GITHUB_APP_INSTALLATION_ID:-}" ]; then
        return
    fi

    echo "[Setup] Generating GitHub token from App credentials..."
    local token
    token=$("${SCRIPT_DIR}/scripts/generate-github-token.sh") || {
        echo "[Setup] Warning: Failed to generate GitHub App token" >&2
        return
    }

    if [ -n "$token" ]; then
        export GITHUB_TOKEN="$token"
        export GH_TOKEN="$token"
        echo "[Setup] GitHub App installation token generated (expires in ~1 hour)"
    fi
}

# ── git configuration ────────────────────────────────────────────────────────

setup_git_config() {
    git config --global user.email "agent0@fanatics.com"
    git config --global user.name "Agent0"
    git config --global --add safe.directory '*'

    mkdir -p /root/.config/git
    grep -qxF '.agent0.json' /root/.config/git/ignore 2>/dev/null || \
        echo '.agent0.json' >> /root/.config/git/ignore
    git config --global core.excludesFile /root/.config/git/ignore
}

setup_credential_helpers() {
    if [ -n "$GITHUB_TOKEN" ]; then
        cat > /usr/local/bin/git-credential-github << 'CREDEOF'
#!/bin/bash
if [[ "$1" == "get" ]]; then
    while read line; do
        [[ "$line" == host=github.com* ]] && {
            echo "username=x-access-token"
            echo "password=$GITHUB_TOKEN"
            exit 0
        }
    done
fi
CREDEOF
        chmod +x /usr/local/bin/git-credential-github
        git config --global credential.https://github.com.helper "/usr/local/bin/git-credential-github"
    fi

    if [ -n "${BITBUCKET_ACCESS_TOKEN:-}" ] || [ -n "${BITBUCKET_TOKEN:-}" ]; then
        cat > /usr/local/bin/git-credential-bitbucket << 'CREDEOF'
#!/bin/bash
if [[ "$1" == "get" ]]; then
    while read line; do
        [[ "$line" == host=bitbucket.org* ]] && {
            if [ -n "${BITBUCKET_ACCESS_TOKEN:-}" ]; then
                echo "username=x-token-auth"
                echo "password=$BITBUCKET_ACCESS_TOKEN"
            else
                echo "username=${BITBUCKET_TOKEN%%:*}"
                echo "password=${BITBUCKET_TOKEN#*:}"
            fi
            exit 0
        }
    done
fi
CREDEOF
        chmod +x /usr/local/bin/git-credential-bitbucket
        git config --global credential.https://bitbucket.org.helper "/usr/local/bin/git-credential-bitbucket"
    fi
}

# ── figma oauth credentials ──────────────────────────────────────────────────

setup_figma_credentials() {
    local secret_id="${FIGMA_OAUTH_AWS_SECRET_ID:-}"
    local region="${AWS_REGION:-us-east-1}"

    if [[ -z "$secret_id" ]]; then
        return
    fi

    echo "[Setup] Loading Figma OAuth token from AWS Secrets Manager..."
    local creds_dir="/root/.claude"
    local creds_file="$creds_dir/.credentials.json"
    mkdir -p "$creds_dir"

    local secret_json
    secret_json=$(aws secretsmanager get-secret-value \
        --secret-id "$secret_id" \
        --region "$region" \
        --query 'SecretString' \
        --output text 2>/dev/null) || {
        echo "[Setup] Warning: Could not fetch Figma token from AWS SM ($secret_id)"
        return
    }

    local figma_key figma_entry
    figma_key=$(echo "$secret_json" | jq -r '.key // empty')
    figma_entry=$(echo "$secret_json" | jq -c '.entry // empty')

    if [[ -z "$figma_key" || -z "$figma_entry" ]]; then
        echo "[Setup] Warning: Invalid Figma token structure in AWS SM"
        return
    fi

    # Merge into existing .credentials.json (or create new)
    if [[ -f "$creds_file" ]]; then
        local existing
        existing=$(cat "$creds_file")
        echo "$existing" | jq --arg k "$figma_key" --argjson v "$figma_entry" \
            '.mcpOAuth[$k] = $v' > "$creds_file"
    else
        jq -n --arg k "$figma_key" --argjson v "$figma_entry" \
            '{ mcpOAuth: { ($k): $v } }' > "$creds_file"
    fi

    chmod 600 "$creds_file"
    echo "[Setup] Figma OAuth token loaded into $creds_file"
}

# ── mcp runtime config ────────────────────────────────────────────────────────

generate_mcp_runtime_config() {
    local creds_file="/root/.claude/.credentials.json"
    local mcp_config="/root/.claude/mcp-runtime.json"

    mkdir -p /root/.claude

    local access_token=""
    if [[ -f "$creds_file" ]] && command -v python3 &>/dev/null; then
        access_token=$(python3 -c "
import json, sys
try:
    d = json.load(open('$creds_file'))
    keys = list(d.get('mcpOAuth', {}).keys())
    figma_keys = [k for k in keys if k.startswith('figma')]
    if figma_keys:
        print(d['mcpOAuth'][figma_keys[0]].get('accessToken', ''))
except Exception:
    pass
" 2>/dev/null)
    fi

    if [[ -n "$access_token" ]]; then
        cat > "$mcp_config" << MCPEOF
{
  "mcpServers": {
    "figma": {
      "command": "npx",
      "args": ["mcp-remote", "https://mcp.figma.com/mcp", "--header", "Authorization:Bearer ${access_token}"]
    }
  }
}
MCPEOF
        echo "[Setup] Generated MCP runtime config with Figma auth"
    else
        cat > "$mcp_config" << MCPEOF
{
  "mcpServers": {}
}
MCPEOF
        echo "[Setup] Generated empty MCP runtime config (no Figma token yet)"
    fi
}

# ── ejson ────────────────────────────────────────────────────────────────────

setup_ejson_keys() {
    echo "[Setup] Configuring ejson keys..."
    mkdir -p /opt/ejson/keys
    mkdir -p /repos/.ejson-keys

    if [ -n "$LIVE_API_EJSON_KEY" ] && [ -n "$LIVE_API_EJSON_PUBKEY" ]; then
        echo "$LIVE_API_EJSON_KEY" > "/opt/ejson/keys/$LIVE_API_EJSON_PUBKEY"
        echo "$LIVE_API_EJSON_KEY" > "/repos/.ejson-keys/$LIVE_API_EJSON_PUBKEY"
        echo "[Setup] Created ejson key for live-api"
    fi

    if [ -n "$LIVE_WEB_EJSON_KEY" ] && [ -n "$LIVE_WEB_EJSON_PUBKEY" ]; then
        echo "$LIVE_WEB_EJSON_KEY" > "/opt/ejson/keys/$LIVE_WEB_EJSON_PUBKEY"
        echo "$LIVE_WEB_EJSON_KEY" > "/repos/.ejson-keys/$LIVE_WEB_EJSON_PUBKEY"
        echo "[Setup] Created ejson key for live-web"
    fi

    if [ -n "$BACK_OFFICE_GO_EJSON_KEY" ] && [ -n "$BACK_OFFICE_GO_EJSON_PUBKEY" ]; then
        echo "$BACK_OFFICE_GO_EJSON_KEY" > "/opt/ejson/keys/$BACK_OFFICE_GO_EJSON_PUBKEY"
        echo "$BACK_OFFICE_GO_EJSON_KEY" > "/repos/.ejson-keys/$BACK_OFFICE_GO_EJSON_PUBKEY"
        echo "[Setup] Created ejson key for back-office-go"
    fi

    if [ -n "$COLLECT_WEB_EJSON_KEY" ] && [ -n "$COLLECT_WEB_EJSON_PUBKEY" ]; then
        echo "$COLLECT_WEB_EJSON_KEY" > "/opt/ejson/keys/$COLLECT_WEB_EJSON_PUBKEY"
        echo "$COLLECT_WEB_EJSON_KEY" > "/repos/.ejson-keys/$COLLECT_WEB_EJSON_PUBKEY"
        echo "[Setup] Created ejson key for collect-web"
    fi

    chmod 600 /opt/ejson/keys/* 2>/dev/null || true
    chmod 600 /repos/.ejson-keys/* 2>/dev/null || true
}

# ── repository setup ─────────────────────────────────────────────────────────

setup_repo_links() {
    local repo_path="$1"
    local repo_name=$(basename "$repo_path")

    echo "[Setup] Configuring $repo_name..."

    local template_dir="/app/templates/$repo_name"

    if [[ "$repo_name" == "live-api" ]]; then
        cd "$repo_path"

        for sibling in live-web live-os back-office-go pwcc product-sync-service collect-web unified-seller-tools data-dbt-airflow umbrella fanatics-live-ios fanatics-live-android sensu fanatics-botnet plans; do
            if [[ ! -e "$sibling" ]] && [[ -d "../$sibling" ]]; then
                ln -sf "../$sibling" "$sibling"
                echo "[Setup] Created symlink: $sibling -> ../$sibling"
            fi
        done

        if [[ -f "$template_dir/.envrc" ]]; then
            cp "$template_dir/.envrc" .envrc
            echo "[Setup] Copied Docker-compatible .envrc"
        fi

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        cd - > /dev/null

    elif [[ "$repo_name" == "back-office-go" ]]; then
        cd "$repo_path"

        for sibling in live-api live-web live-os pwcc plans; do
            if [[ ! -e "$sibling" ]] && [[ -d "../$sibling" ]]; then
                ln -sf "../$sibling" "$sibling"
                echo "[Setup] Created symlink: $sibling -> ../$sibling"
            fi
        done

        if [[ -f "$template_dir/.envrc" ]]; then
            cp "$template_dir/.envrc" .envrc
            echo "[Setup] Copied Docker-compatible .envrc"
        fi

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        # Pre-download Go dependencies so worktree creation is fast
        eval "$(ejson2env secrets.ejson 2>/dev/null)" || true
        go mod download 2>/dev/null || echo "[Setup] Warning: go mod download failed"

        cd - > /dev/null

    elif [[ "$repo_name" == "umbrella" ]]; then
        cd "$repo_path"

        for sibling in live-api live-web live-os back-office-go pwcc plans; do
            if [[ ! -e "$sibling" ]] && [[ -d "../$sibling" ]]; then
                ln -sf "../$sibling" "$sibling"
                echo "[Setup] Created symlink: $sibling -> ../$sibling"
            fi
        done

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        # Write SOPS age key for mise secrets decryption
        if [[ -n "${UMBRELLA_SOPS_AGE_KEY:-}" ]]; then
            mkdir -p ~/.config/mise/sops/age
            echo "$UMBRELLA_SOPS_AGE_KEY" > ~/.config/mise/sops/age/fanatics.txt
            echo "[Setup] Wrote SOPS age key for umbrella"
        fi

        # Run mise setup if available
        if command -v mise &>/dev/null; then
            mise trust 2>/dev/null || true
            mise install 2>/dev/null || echo "[Setup] Warning: mise install failed"
        fi

        cd - > /dev/null

    elif [[ "$repo_name" == "fanatics-live-ios" ]]; then
        cd "$repo_path"

        for sibling in live-api live-web live-os back-office-go pwcc plans; do
            if [[ ! -e "$sibling" ]] && [[ -d "../$sibling" ]]; then
                ln -sf "../$sibling" "$sibling"
                echo "[Setup] Created symlink: $sibling -> ../$sibling"
            fi
        done

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        cd - > /dev/null

    elif [[ "$repo_name" == "fanatics-live-android" ]]; then
        cd "$repo_path"

        for sibling in live-api live-web live-os back-office-go pwcc plans; do
            if [[ ! -e "$sibling" ]] && [[ -d "../$sibling" ]]; then
                ln -sf "../$sibling" "$sibling"
                echo "[Setup] Created symlink: $sibling -> ../$sibling"
            fi
        done

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        cd - > /dev/null

    elif [[ "$repo_name" == "sensu" ]]; then
        cd "$repo_path"

        for sibling in live-api live-web live-os plans; do
            if [[ ! -e "$sibling" ]] && [[ -d "../$sibling" ]]; then
                ln -sf "../$sibling" "$sibling"
                echo "[Setup] Created symlink: $sibling -> ../$sibling"
            fi
        done

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        cd - > /dev/null

    elif [[ "$repo_name" == "agentskills" ]]; then
        cd "$repo_path"

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        cd - > /dev/null

    elif [[ "$repo_name" == "unified-seller-tools" ]]; then
        cd "$repo_path"

        for sibling in live-api live-web live-os plans; do
            if [[ ! -e "$sibling" ]] && [[ -d "../$sibling" ]]; then
                ln -sf "../$sibling" "$sibling"
                echo "[Setup] Created symlink: $sibling -> ../$sibling"
            fi
        done

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        pnpm install 2>/dev/null || echo "[Setup] Warning: pnpm install failed for unified-seller-tools"

        cd - > /dev/null

    elif [[ "$repo_name" == "fanatics-botnet" ]]; then
        cd "$repo_path"

        for sibling in live-api live-web live-os plans; do
            if [[ ! -e "$sibling" ]] && [[ -d "../$sibling" ]]; then
                ln -sf "../$sibling" "$sibling"
                echo "[Setup] Created symlink: $sibling -> ../$sibling"
            fi
        done

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        # Install all deps (--prod=false ensures devDependencies despite NODE_ENV=production)
        pnpm install --prod=false 2>/dev/null || echo "[Setup] Warning: pnpm install failed for fanatics-botnet"

        cd - > /dev/null

    elif [[ "$repo_name" == "data-dbt-airflow" ]]; then
        cd "$repo_path"

        for sibling in live-api back-office-go plans; do
            if [[ ! -e "$sibling" ]] && [[ -d "../$sibling" ]]; then
                ln -sf "../$sibling" "$sibling"
                echo "[Setup] Created symlink: $sibling -> ../$sibling"
            fi
        done

        if [[ -f "$template_dir/.worktree.config.local" ]]; then
            cp "$template_dir/.worktree.config.local" .worktree.config.local
            echo "[Setup] Copied .worktree.config.local"
        fi

        cd - > /dev/null
    fi
}

_default_branch() {
    git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@^refs/remotes/origin/@@' \
        || echo "main"
}

_pull_latest() {
    local origin_url="$1"
    git remote set-url origin "$origin_url"
    git fetch origin
    local branch
    branch=$(_default_branch)
    git reset --hard "origin/${branch}"
}

clone_repos() {
    if [ -z "$GITHUB_TOKEN" ] || [ ! -d "/repos" ]; then
        return
    fi

    echo "[Setup] Cloning repositories..."
    pushd /repos > /dev/null

    local pids=()
    for repo in $GITHUB_REPOS; do
        (
            if [ ! -d "$repo" ]; then
                echo "[Setup] Cloning $repo..."
                git clone "https://github.com/fanatics-live/$repo.git" || echo "Warning: Failed to clone $repo"
            else
                echo "[Setup] $repo already exists, pulling latest..."
                (cd "$repo" && _pull_latest "https://github.com/fanatics-live/$repo.git")
            fi
        ) &
        pids+=($!)
    done

    if [ -n "${BITBUCKET_ACCESS_TOKEN:-}" ] || [ -n "${BITBUCKET_TOKEN:-}" ]; then
        (
            if [ ! -d "pwcc" ]; then
                echo "[Setup] Cloning pwcc from Bitbucket..."
                git clone "https://bitbucket.org/pwccauctions/pwcc.git" || echo "Warning: Failed to clone pwcc"
            else
                echo "[Setup] pwcc already exists, pulling latest..."
                (cd "pwcc" && _pull_latest "https://bitbucket.org/pwccauctions/pwcc.git")
            fi
        ) &
        pids+=($!)
    else
        echo "[Setup] Skipping pwcc clone (BITBUCKET_ACCESS_TOKEN or BITBUCKET_TOKEN not set)"
    fi

    for pid in "${pids[@]}"; do wait "$pid" || true; done

    popd > /dev/null
    echo "[Setup] Repository cloning complete"
}

# ── elixir / deps ────────────────────────────────────────────────────────────

setup_elixir_env() {
    if [[ ! -d "$MAIN_REPO_PATH" ]] || [[ ! -f "$MAIN_REPO_PATH/secrets.ejson" ]]; then
        return
    fi

    echo "[Setup] Configuring Elixir environment for live-api..."
    cd "$MAIN_REPO_PATH"

    direnv allow . 2>/dev/null || true
    eval "$(direnv export bash)" 2>/dev/null || true

    if [[ -n "$OBAN_KEY_FINGERPRINT" ]] && [[ -n "$OBAN_LICENSE_KEY" ]]; then
        echo "[Setup] Configuring Oban hex repo..."
        mix hex.repo add oban https://getoban.pro/repo \
            --fetch-public-key "$OBAN_KEY_FINGERPRINT" \
            --auth-key "$OBAN_LICENSE_KEY" 2>/dev/null || true
    fi

    echo "[Setup] Installing Elixir dependencies..."
    mix deps.get || echo "Warning: Failed to install dependencies"

    cd - > /dev/null
}

# ── claude plugins ───────────────────────────────────────────────────────────

install_claude_plugins() {
    echo "[Setup] Installing Claude Code plugins..."
    claude plugin marketplace add fanatics-live/agentskills 2>/dev/null || true
    claude plugin marketplace update fanatics-live 2>/dev/null || true
    echo "[Setup] Claude marketplace registered"
    # Skills are synced from manifest.json by SkillLoader.syncSkillsToClaude()
    # on each session start — no need to install plugins or copy templates here.
}

# ── agentskills repo (legacy — now cloned via GITHUB_REPOS / clone_repos) ──
# SkillLoader.refresh() handles runtime git pull --ff-only for periodic updates.

# ── memory ───────────────────────────────────────────────────────────────────

setup_memory_repo() {
    if [[ "$MEMORY_GIT_ENABLED" == "false" ]]; then
        echo "[Setup] Memory git sync disabled (MEMORY_GIT_ENABLED=false)"
        return
    fi

    if [[ -z "$GITHUB_TOKEN" ]]; then
        echo "[Setup] Skipping memory repo clone (no GITHUB_TOKEN)"
        return
    fi

    local MEMORY_REPO="${MEMORY_REPO:-https://github.com/fanatics-live/agent0-memory.git}"
    local MEMORY_PATH="${MEMORY_PATH:-/memory}"

    echo "[Setup] Setting up memory git repository..."

    if [[ -d "$MEMORY_PATH/.git" ]]; then
        echo "[Setup] Memory repo exists, pulling latest..."
        (cd "$MEMORY_PATH" && \
            git remote set-url origin "$MEMORY_REPO" 2>/dev/null || true && \
            git pull --rebase origin main) || echo "[Setup] Warning: Failed to pull memory repo"
    else
        if [[ -d "$MEMORY_PATH" ]] && [[ "$(ls -A $MEMORY_PATH 2>/dev/null)" ]]; then
            echo "[Setup] Memory directory has files but no git repo - initializing..."
            (cd "$MEMORY_PATH" && \
                git init && \
                git remote add origin "$MEMORY_REPO" && \
                git fetch origin main && \
                git checkout -b main && \
                git add -A && \
                git commit -m "Initial commit from existing files" --allow-empty) || echo "[Setup] Warning: Failed to init memory repo"
        else
            echo "[Setup] Cloning memory repo..."
            local TEMP_DIR=$(mktemp -d)
            if git clone --depth 1 "$MEMORY_REPO" "$TEMP_DIR"; then
                mkdir -p "$MEMORY_PATH"
                mv "$TEMP_DIR"/.git "$MEMORY_PATH/"
                mv "$TEMP_DIR"/* "$MEMORY_PATH/" 2>/dev/null || true
                mv "$TEMP_DIR"/.[!.]* "$MEMORY_PATH/" 2>/dev/null || true
                rm -rf "$TEMP_DIR"
                echo "[Setup] Memory repo cloned to $MEMORY_PATH"
            else
                echo "[Setup] Warning: Failed to clone memory repo"
                rm -rf "$TEMP_DIR"
            fi
        fi
    fi

    if [[ -d "$MEMORY_PATH/.git" ]]; then
        (cd "$MEMORY_PATH" && \
            git config user.email "${GIT_AUTHOR_EMAIL:-agent0@fanatics.com}" && \
            git config user.name "${GIT_AUTHOR_NAME:-agent0-memory-service}")
        echo "[Setup] Memory repo configured"
    fi
}

setup_memory_config() {
    echo "[Setup] Configuring memory system..."
    mkdir -p /memory/slack/incidents
    mkdir -p /memory/slack/threads
    mkdir -p /memory/slack/conversations
    mkdir -p /memory/slack/raw/incidents
    mkdir -p /memory/slack/raw/threads

    # memory-config.json is read directly from /app/config/ at runtime
    # (no need to copy into the /memory/ git data repo)
}

# ── settings.json ────────────────────────────────────────────────────────────

generate_settings() {
    echo "[Setup] Generating dynamic ~/.claude/settings.json..."

    local dirs=""
    for repo in $GITHUB_REPOS pwcc; do
        if [ -d "/repos/$repo" ]; then
            if [ -n "$dirs" ]; then
                dirs="$dirs,"
            fi
            dirs="$dirs\n      \"/repos/$repo\""
        fi
    done

    mkdir -p /repos/sessions
    if [ -n "$dirs" ]; then
        dirs="$dirs,\n      \"/repos/sessions\""
    else
        dirs="\n      \"/repos/sessions\""
    fi

    local enabled_plugins=""
    local plugins_file="/root/.claude/plugins/installed_plugins.json"
    if [ -f "$plugins_file" ] && command -v jq &> /dev/null; then
        local plugin_names=$(jq -r '.plugins | keys[]' "$plugins_file" 2>/dev/null)
        for plugin in $plugin_names; do
            if [ -n "$enabled_plugins" ]; then
                enabled_plugins="$enabled_plugins,"
            fi
            enabled_plugins="$enabled_plugins\n    \"$plugin\": true"
        done
        echo "[Setup] Found installed plugins: $plugin_names"
    else
        echo "[Setup] No installed plugins found or jq not available"
    fi

    cat > /root/.claude/settings.json << EOF
{
  "permissions": {
    "allow": [
      "mcp__datadog__search-logs",
      "mcp__datadog__get-logs",
      "mcp__datadog__search-metrics",
      "mcp__datadog__get-metrics",
      "mcp__datadog__search-traces",
      "mcp__datadog__get-trace",
      "mcp__datadog__search-monitors",
      "mcp__datadog__search-incidents",
      "mcp__datadog__search-hosts",
      "mcp__datadog__search-events",
      "mcp__datadog__search-dashboards",
      "mcp__datadog__search-services",
      "mcp__figma__get_metadata",
      "mcp__figma__get_design_context",
      "mcp__figma__get_screenshot",
      "mcp__figma__get_variable_defs",
      "mcp__figma__get_code_connect_map",
      "mcp__figma__add_code_connect_map",
      "mcp__figma__get_code_connect_suggestions",
      "mcp__figma__send_code_connect_mappings",
      "mcp__figma__generate_figma_design",
      "mcp__figma__generate_diagram",
      "mcp__figma__get_figjam",
      "mcp__figma__create_design_system_rules",
      "mcp__figma__whoami",
      "Bash(mariadb:*)",
      "Bash(mysql:*)",
      "Bash(psql:*)",
      "Bash(cat:*)",
      "Bash(grep:*)",
      "Bash(find:*)",
      "Bash(ls:*)",
      "Bash(head:*)",
      "Bash(tail:*)",
      "Bash(wc:*)",
      "Bash(git:*)",
      "Bash(gh:*)",
      "Bash(mix:*)",
      "Bash(npm:*)",
      "Bash(cd:*)",
      "Bash(mkdir:*)",
      "Bash(rm:*)",
      "Bash(cp:*)",
      "Bash(mv:*)",
      "Bash(chmod:*)",
      "Bash(ssh:*)",
      "Bash(PGPASSWORD=*)",
      "Bash(lsof:*)",
      "Bash(pkill:*)",
      "Bash(curl:*)",
      "Bash(go:*)",
      "Bash(golangci-lint:*)",
      "Bash(task:*)",
      "Bash(buf:*)",
      "Bash(mise:*)",
      "Bash(./gradlew:*)",
      "Bash(gradle:*)",
      "Bash(pnpm:*)",
      "Bash(ts-node:*)",
      "Bash(npx:*)",
      "Bash(asdf:*)",
      "Bash(eval:*)",
      "Bash(ejson2env:*)",
      "Bash(bash:*)",
      "Bash(source:*)",
      "Edit",
      "Write",
      "Read(//repos/**)",
      "Read(//root/.claude/**)"
    ],
    "additionalDirectories": [$(echo -e "$dirs")
    ]
  },
  "enabledPlugins": {$(echo -e "$enabled_plugins")
  }
}
EOF
    echo "[Setup] Generated settings.json with existing repos and enabled plugins"
}

# ── orchestrator — runs the full init sequence ───────────────────────────────

run_full_setup() {
    generate_github_app_token
    setup_git_config
    setup_credential_helpers
    setup_ejson_keys
    setup_figma_credentials
    clone_repos

    # Post-clone setup: five independent tracks run in parallel
    echo "[Setup] Running post-clone setup in parallel..."
    local setup_pids=()

    # Track 1: live-api repo links + Elixir deps
    (
        if [[ -d "$MAIN_REPO_PATH" ]]; then
            setup_repo_links "$MAIN_REPO_PATH"
        fi
        setup_elixir_env
    ) &
    setup_pids+=($!)

    # Track 2: back-office-go repo links + Go deps
    (
        if [[ -d "/repos/back-office-go" ]]; then
            setup_repo_links "/repos/back-office-go"
        fi
    ) &
    setup_pids+=($!)

    # Track 3: umbrella repo links + mise
    (
        if [[ -d "/repos/umbrella" ]]; then
            setup_repo_links "/repos/umbrella"
        fi
    ) &
    setup_pids+=($!)

    # Track 4: fanatics-live-ios repo links
    (
        if [[ -d "/repos/fanatics-live-ios" ]]; then
            setup_repo_links "/repos/fanatics-live-ios"
        fi
    ) &
    setup_pids+=($!)

    # Track 5: fanatics-live-android repo links
    (
        if [[ -d "/repos/fanatics-live-android" ]]; then
            setup_repo_links "/repos/fanatics-live-android"
        fi
    ) &
    setup_pids+=($!)

    # Track 6: sensu repo links + npm deps
    (
        if [[ -d "/repos/sensu" ]]; then
            setup_repo_links "/repos/sensu"
        fi
    ) &
    setup_pids+=($!)

    # Track 7: fanatics-botnet repo links
    (
        if [[ -d "/repos/fanatics-botnet" ]]; then
            setup_repo_links "/repos/fanatics-botnet"
        fi
    ) &
    setup_pids+=($!)

    # Track 8: unified-seller-tools repo links
    (
        if [[ -d "/repos/unified-seller-tools" ]]; then
            setup_repo_links "/repos/unified-seller-tools"
        fi
    ) &
    setup_pids+=($!)

    # Track 9: data-dbt-airflow repo links
    (
        if [[ -d "/repos/data-dbt-airflow" ]]; then
            setup_repo_links "/repos/data-dbt-airflow"
        fi
    ) &
    setup_pids+=($!)

    # Track 10: Claude plugins
    (
        install_claude_plugins
    ) &
    setup_pids+=($!)

    # Track 11: agentskills repo links
    (
        if [[ -d "/repos/agentskills" ]]; then
            setup_repo_links "/repos/agentskills"
        fi
    ) &
    setup_pids+=($!)

    # Track 12: memory repo + config
    (
        setup_memory_repo
        setup_memory_config
    ) &
    setup_pids+=($!)

    for pid in "${setup_pids[@]}"; do wait "$pid" || true; done
    echo "[Setup] Parallel post-clone setup complete"

    generate_settings
    generate_mcp_runtime_config

    # Deploy static CLAUDE.md (behavioral rules) — only if not already present
    # (the PVC persists it between restarts; this is a first-deploy seed)
    local claude_md="/root/.claude/CLAUDE.md"
    local template_claude_md="/app/templates/.claude/CLAUDE.md"
    if [[ ! -f "$claude_md" ]] && [[ -f "$template_claude_md" ]]; then
        cp "$template_claude_md" "$claude_md"
        echo "[Setup] Deployed static CLAUDE.md"
    fi

}
