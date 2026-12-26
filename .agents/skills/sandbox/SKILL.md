---
name: sandbox
description: Build Claude Code sandbox settings for a session limited to given paths and hosts, or wrap a whole session in bubblewrap. Use when a session or launcher should start Claude sandboxed, or to change what a sandboxed session can reach.
---

# Sandbox

These scripts print JSON for `claude --settings`. The settings turn on Claude
Code's sandbox for Bash commands, and deny Claude's file tools the paths they
hide. `scripts/` below is this skill's `scripts/`, at
`.agents/skills/sandbox/scripts/` in this repo.

Settings take effect when a session starts or resumes. Pass them with
`--settings`:

```sh
claude --settings "$(scripts/preset child "$PWD" | jq -c .)" ...
```

The sandbox fails closed: a session that cannot start its sandbox does not
start.

## Build settings

`scripts/settings [<option>]...` with no options gives the base sandbox:

- Commands write only the working directory and temp files.
- Hidden from commands and file tools: Claude's own state (`~/.claude`
  sessions, projects, history and credentials, `~/.local/share/claude`, and
  the full sandbox's config dirs in `~/.local/share/claude-children`),
  the user's tmux sockets, `/run/user/<uid>` and the system bus.
- Commands reach only the default hosts: GitHub, the npm registry and the Nix
  cache.

Options add to the base. Run `scripts/settings --help` for the list:
`--write`, `--deny-write`, `--read`, `--hide`, `--host`, `--env` and
`--unix-sockets`. Paths must be absolute.

## Presets

`scripts/preset <name> [<settings option>]...` builds settings for a kind of
session. Extra options pass through to `settings`.

- `child <worktree>`: a session that works in one git worktree. It may also
  write the repo's git store, except its `config` and `hooks`, and a shared
  cache in `~/.cache/claude-children`. Writes to git config fail, so
  `git push -u` and branch tracking fail: push with `git push origin <branch>`.
- `orchestrator`: not built yet. A sandboxed orchestrator cannot reach tmux,
  so it needs a way to start and stop children from inside the sandbox first.

## Wrap the whole process

`scripts/wrap child` runs a whole command in bubblewrap, not only its Bash
commands. Run `scripts/wrap` for its usage. Pass the preset's settings to the
command too, for its host list. Inside:

- The command writes only the worktree, the repo's git store, the config dir
  and `~/.cache/claude-children`. In the git store, `config`, `hooks`, `info`
  and the other worktrees stay read-only.
- `CLAUDE_CONFIG_DIR` is the config dir. It sees the user's `CLAUDE.md`,
  `settings.json`, `hooks`, `skills` and `agents` read-only, and keeps its own
  login, sessions and transcripts. A new config dir starts logged out.
- Hidden: `~/.claude` except its `hooks`, `~/.claude.json`,
  `~/.local/share/claude` except the command itself, the other children's
  config dirs, `~/.local/share/orchestrator`, `/run/user/<uid>` and the
  system bus. `/tmp` is empty and private, so no tmux or other socket there
  is reachable.
- It has its own process, IPC and user namespaces, so it cannot see or signal
  the user's processes. It shares the network.

## Not here yet

Each of these builds on the scripts above as its own change:

- A private network: the wrapped process shares the host network, so
  abstract Unix sockets stay reachable, and only its Bash commands get the
  host list.
- Token scoping: give a session only the tokens it needs. Add a `settings`
  option that clears the other token variables.
- Host allow-lists: a per-preset host list in place of the fixed default
  hosts in `scripts/settings`.
- Memory caps: a per-session cgroup limit, set by the launcher.
- A scope's own store for bare `bd`: a preset sets `BEADS_DIR` with `--env`.
- The `orchestrator` preset, above.
