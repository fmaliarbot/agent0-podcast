#!/bin/bash
# Create a coding worktree for a child agent.
# Owned by agent0 — no dependency on external skill scripts.
#
# Usage: create-coding-worktree.sh <branch> <base-branch> <worktree-path> <main-repo-path> [extra-symlink:target ...]
#
# Reads .worktree.config.local from the main repo for SYMLINKS/COPIES arrays.
# Missing symlink targets are silently skipped (not fatal).
# No setup commands are run — the child Claude agent handles its own deps.

BRANCH="$1"
BASE_BRANCH="${2:-main}"
WORKTREE_PATH="$3"
MAIN_REPO_PATH="$4"
shift 4

if [ -z "$BRANCH" ] || [ -z "$WORKTREE_PATH" ] || [ -z "$MAIN_REPO_PATH" ]; then
    echo "Usage: $0 <branch> <base-branch> <worktree-path> <main-repo-path> [extra-symlink:target ...]" >&2
    exit 1
fi

# 1. Create git worktree
echo "[worktree] Creating worktree: $BRANCH from $BASE_BRANCH"
git -C "$MAIN_REPO_PATH" worktree add "$WORKTREE_PATH" -b "$BRANCH" "$BASE_BRANCH"

cd "$WORKTREE_PATH" || exit 1

# 2. Source config if it exists (gitignored, so copy from main repo)
SYMLINKS=()
COPIES=()
SETUP_COMMANDS=()

CONFIG_FILE="$MAIN_REPO_PATH/.worktree.config.local"
if [ -f "$CONFIG_FILE" ]; then
    echo "[worktree] Loading config from $CONFIG_FILE"
    source "$CONFIG_FILE"
fi

# 3. Create symlinks (skip missing targets gracefully)
for entry in "${SYMLINKS[@]}"; do
    if [[ "$entry" == *:* ]]; then
        name="${entry%%:*}"
        target="${entry#*:}"
        if [[ "$target" == ../* ]]; then
            full_target="$MAIN_REPO_PATH/$target"
        else
            full_target="$target"
        fi
    else
        name="$entry"
        full_target="$MAIN_REPO_PATH/$entry"
    fi

    if [ -e "$full_target" ] && [ ! -e "$name" ]; then
        ln -sf "$full_target" "$name"
        echo "[worktree] Symlinked: $name"
    fi
done

# 4. Copy files
for entry in "${COPIES[@]}"; do
    src="$MAIN_REPO_PATH/$entry"
    if [ -e "$src" ] && [ ! -e "$entry" ]; then
        cp -r "$src" "$entry"
        echo "[worktree] Copied: $entry"
    fi
done

# 5. Extra symlinks from command line (e.g. plans:/path/to/plans-worktree)
for arg in "$@"; do
    if [[ "$arg" == *:* ]]; then
        name="${arg%%:*}"
        target="${arg#*:}"
        if [ -e "$target" ] && [ ! -e "$name" ]; then
            ln -sf "$target" "$name"
            echo "[worktree] Symlinked (extra): $name"
        fi
    fi
done

# 6. Run setup commands (failures are non-fatal)
for cmd in "${SETUP_COMMANDS[@]}"; do
    echo "[worktree] Running: $cmd"
    eval "$cmd" || echo "[worktree] Warning: command failed (non-fatal): $cmd"
done

# 7. Hide symlinked items from git status
for entry in "${SYMLINKS[@]}"; do
    name="${entry%%:*}"
    if git ls-files --error-unmatch "$name" &>/dev/null; then
        git update-index --skip-worktree "$name" 2>/dev/null
    else
        EXCLUDE_FILE="$(git rev-parse --git-path info/exclude)"
        mkdir -p "$(dirname "$EXCLUDE_FILE")"
        if [ -e "$name" ] && ! grep -q "^${name}$" "$EXCLUDE_FILE" 2>/dev/null; then
            echo "$name" >> "$EXCLUDE_FILE"
        fi
    fi
done

echo "[worktree] Done: $WORKTREE_PATH (branch: $BRANCH)"
