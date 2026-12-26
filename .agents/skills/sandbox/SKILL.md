---
name: sandbox
description: Run a whole Claude session in bubblewrap, limited to one git worktree. Use when a session or launcher should start Claude sandboxed, or to change what a sandboxed session can reach.
---

# Sandbox

`scripts/wrap child` runs a command, such as `claude`, in bubblewrap for one
linked worktree of one repo. `scripts/` is this skill's `scripts/`, at
`.agents/skills/sandbox/scripts/` in this repo. Run `scripts/wrap` for its
usage. Inside:

- The command writes only the worktree, the repo's git store, the config dir
  and its own cache under `~/.cache/claude-children`. In the git store,
  `config`, `HEAD`, `hooks`, `info`, `modules` and the other worktrees stay
  read-only, so `git push -u`, branch tracking and new submodules fail: push
  with `git push origin <branch>`.
- `CLAUDE_CONFIG_DIR` is the config dir. It sees the user's `CLAUDE.md`,
  `settings.json`, `hooks`, `skills` and `agents` read-only, and keeps its own
  sessions and transcripts.
- Login: `wrap` copies the user's access token into the config dir, without
  the refresh token, and copies it again each minute while the command runs.
  A refresh token works only once, so a copy of it would log the user out
  when either side refreshed. The copy expires with the user's own access
  token: if no session outside the sandbox refreshes that in time, the child
  fails to authenticate, and may need a restart once one does. After
  `/login` in the child, it keeps its own login, and `wrap` leaves that
  alone.
- First run: before each start, `wrap` copies the user's onboarding state and
  whether they saw the Remote Control notice into the config dir's
  `.claude.json`, and nothing else from the user's. The theme comes
  from `settings.json`.
- `$HOME` is empty apart from, read-only, the nix profile
  (`~/.nix-profile`, `~/.local/state/nix/profiles`, `~/.config/nix`), the
  user's git config (`~/.gitconfig`, `~/.gitconfig.local`,
  `~/.gitignore_global`), `~/.claude/hooks` and the command itself, and,
  writable, the worktree, the git store, the config dir and the cache. Shell
  init files, `~/.ssh` and other repos are out of sight. `/run/user/<uid>`
  and the system bus are hidden, and `/tmp` is empty and private, so no tmux
  or other socket there is reachable.
- Environment: only a fixed list of variables passes in, such as `PATH`,
  `HOME`, the terminal, locale and nix ones, and one credential,
  `PERSONAL_ACCESS_TOKEN`. `GH_TOKEN` is set to it, so `gh` and the user's
  `gh` credential helper push with it. Other tokens in the user's
  environment stay out.
- Nix runs installed tools, but cannot evaluate or build: its store and
  database are read-only.
- It has its own process, IPC and user namespaces, so it cannot see or signal
  the user's processes. It shares the network.

## Not here yet

Each of these is its own change:

- A private network with a host allow-list: the wrapped process shares the
  host network, so it reaches any host, and abstract Unix sockets stay
  reachable.
- Token scoping: `PERSONAL_ACCESS_TOKEN` reaches every child unscoped, and
  repos that need another token, such as `NYCDSA_ACCESS_TOKEN`, get none.
- Memory caps: a per-session cgroup limit.
- A scope's own store for bare `bd`.
- An orchestrator mode. A wrapped orchestrator cannot reach tmux, so it needs
  a way to start and stop children from inside the sandbox first.
