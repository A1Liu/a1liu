code_dir="$HOME/code"
policy_dir="$HOME/.local/state/repo-servers"
claude="$HOME/.local/bin/claude"

usage() {
  echo "usage: repo-servers start|stop <repo> | list | sync" >&2
  exit 2
}

running() {
  tmux list-sessions -F '#{session_name}' 2>/dev/null | sed -n 's/^rc-//p'
}

write_policy() {
  mkdir -p "$policy_dir"
  jq -n --arg git "$code_dir/$1/.git" '{
    permissions: {
      deny: [
        "mcp__claude-code-remote__create_session",
        "Edit(~/.claude/**)",
        "Edit(~/.local/state/repo-servers/**)",
        "Edit(.claude/settings*.json)"
      ],
      disableBypassPermissionsMode: "disable"
    },
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        allowWrite: ["/" + $git],
        denyWrite: ["/" + $git + "/hooks", "/" + $git + "/config"]
      },
      network: {
        allowedDomains: ["github.com", "*.github.com", "*.githubusercontent.com", "registry.npmjs.org"]
      }
    }
  }' > "$policy_dir/$1.json"
}

check_name() {
  [[ "$1" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "bad repo name: $1" >&2; return 1; }
}

start() {
  local repo="$1" dir="$code_dir/$1"
  check_name "$repo" || return 1
  [ -e "$dir/.git" ] || { echo "no git repo at $dir" >&2; return 1; }
  if tmux has-session -t "=rc-$repo" 2>/dev/null; then
    echo "rc-$repo already running"
    return
  fi
  local args=(remote-control --spawn worktree --capacity 2 --no-create-session-in-dir)
  if [ "$repo" != "$orchestrator_repo" ]; then
    write_policy "$repo"
    args+=(--settings "$policy_dir/$repo.json")
  fi
  tmux new-session -d -s "rc-$repo" -c "$dir" \
    systemd-run --user --scope --quiet --slice=claude.slice -p MemoryMax=70% -- "$claude" "${args[@]}"
  echo "started rc-$repo"
}

stop() {
  check_name "$1" || return 1
  if tmux kill-session -t "=rc-$1" 2>/dev/null; then
    echo "stopped rc-$1"
  else
    echo "rc-$1 not running"
  fi
}

sync() {
  local wanted repo
  wanted=$(bd list --json --limit 0 | jq -r '
    [.[] | select(.status != "deferred") | (.labels // [])[] | select(startswith("repo:")) | ltrimstr("repo:")]
    | unique[]')
  while read -r repo; do
    [ -n "$repo" ] && { start "$repo" || true; }
  done <<< "$wanted"
  for repo in $(running); do
    [ "$repo" = "$orchestrator_repo" ] && continue
    grep -qxF "$repo" <<< "$wanted" || stop "$repo"
  done
}

case "${1:-}" in
  start) [ $# -eq 2 ] || usage; start "$2" ;;
  stop) [ $# -eq 2 ] || usage; stop "$2" ;;
  list) running ;;
  sync) sync ;;
  *) usage ;;
esac
