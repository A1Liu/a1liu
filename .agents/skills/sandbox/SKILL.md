---
name: sandbox
description: Build Claude Code sandbox settings for a session limited to given paths and hosts. Use when a session or launcher should start Claude sandboxed, or to change what a sandboxed session can reach.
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
  sessions, projects, history and credentials, and `~/.local/share/claude`),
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

## Not here yet

Each of these builds on the scripts above as its own change:

- Per-child bubblewrap: wrap the whole `claude` process, not only its
  commands. Add a launcher script beside `preset`.
- Token scoping: give a session only the tokens it needs. Add a `settings`
  option that clears the other token variables.
- Host allow-lists: a per-preset host list in place of the fixed default
  hosts in `scripts/settings`.
- Memory caps: a per-session cgroup limit, set by the launcher.
- A scope's own store for bare `bd`: a preset sets `BEADS_DIR` with `--env`.
- The `orchestrator` preset, above.
