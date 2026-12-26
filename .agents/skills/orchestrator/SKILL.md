---
name: orchestrator
description: Start, resume or find the user's cross-repo orchestrator for a scope, a separate Remote Control session that can be limited to one repo. Use when asked to start or restart an orchestrator, to hand it a task, or to track work across repos.
---

# Orchestrator

An orchestrator tracks the user's tasks for one scope and keeps a session per
repo for its tasks. It runs in its own tmux window, not inside this session, so
it keeps going after this session ends. Its instructions are
[orchestrator-brief.md](orchestrator-brief.md).

`scripts/` below is this skill's `scripts/`, at
`.agents/skills/orchestrator/scripts/` in this repo. The orchestrator always
runs from the repo's main checkout, even when you run `spawn` from a worktree.

## Start one

1. Pick the scope. `scripts/scope list` shows the existing ones. If the user
   named none, ask them to pick one or name a new one. If the user already
   runs an orchestrator for that scope in another session, don't start a
   second one.
2. `scripts/spawn <scope> [<repo>]`. It creates the scope if it is missing,
   fills in the brief, and starts the session in window `orchestrator` of tmux
   session `orch-<scope>`. Pass `<repo>`, the repo's path under `~/code` such
   as `foo` or `repos/foo`, to limit it to tasks for that repo.
3. It prints the session id and the claude.ai link. Give the user the link.
   - A folder trust prompt: ask the user, then run
     `scripts/child <scope> trust orchestrator`.
   - `window orchestrator already exists`: run
     `scripts/child <scope> link orchestrator` for its link.
   - Any other refusal: tell the user what it said.

## Resume one

When `link` says Claude exited, or the window is gone:

1. `scripts/child <scope> stop orchestrator`, if the window still exists.
2. `scripts/child <scope> resume orchestrator`. It resumes the session id in
   `scripts/tasks <scope> kv get orchestrator-session`.

## Hand it a task

Send the task to the orchestrator with `SendMessage`. Its name starts as
`<scope>-orchestrator`; `ListAgents` shows the current one.

Stop an orchestrator with `scripts/child <scope> stop orchestrator`, only when
the user asks.

## Edit this skill

In this file, [orchestrator-brief.md](orchestrator-brief.md) and
[repo-brief.md](repo-brief.md), name the script to run, when to run it, and
what to do next. Do not restate what its usage, output or errors already say.
