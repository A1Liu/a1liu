---
name: sandbox
description: Run a whole Claude session in bubblewrap, limited to one git worktree. Use when a session or launcher should start Claude sandboxed, or to change what a sandboxed session can reach.
---

# Sandbox

`scripts/wrap child` runs a command, such as `claude`, in bubblewrap for one
linked worktree of one repo. It refuses a worktree whose git metadata leads
to another repo or another worktree. `scripts/` is this skill's `scripts/`, at
`.agents/skills/sandbox/scripts/` in this repo. Run `scripts/wrap` for its
usage. Inside:

- The command writes only the worktree, the repo's git store, the config dir
  and `~/.cache/claude-children`. In the git store, `config`, `hooks`, `info`
  and the other worktrees stay read-only, so `git push -u` and branch
  tracking fail: push with `git push origin <branch>`.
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
- Hidden: `~/code` except the worktree and the repo's git store, so other
  repos and the main checkout's files are out of sight. `~/.claude` except
  its `hooks`, `~/.claude.json`,
  `~/.local/share/claude` except the command itself, the other children's
  config dirs, `~/.local/share/orchestrator`, `/run/user/<uid>` and the
  system bus. `/tmp` is empty and private, so no tmux or other socket there
  is reachable.
- It has its own process, IPC and user namespaces, so it cannot see or signal
  the user's processes. It shares the network.

## Not here yet

Each of these is its own change:

- A private network with a host allow-list: the wrapped process shares the
  host network, so it reaches any host, and abstract Unix sockets stay
  reachable.
- Token scoping: give a session only the tokens it needs.
- Memory caps: a per-session cgroup limit.
- A scope's own store for bare `bd`.
- An orchestrator mode. A wrapped orchestrator cannot reach tmux, so it needs
  a way to start and stop children from inside the sandbox first.
