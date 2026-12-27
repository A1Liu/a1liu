---
name: sandbox
description: Run a whole Claude session in bubblewrap, limited to one git worktree. Use when a session or launcher should start Claude sandboxed, or to change what a sandboxed session can reach.
---

# Sandbox

`scripts/wrap child` runs a command, such as `claude`, in bubblewrap for one
linked worktree of one repo. Each `--also <repo> <worktree>` adds a linked
worktree of another repo, with the same rules. `scripts/wrap orchestrator` runs an orchestrator
for one scope; see the end. `scripts/` is this skill's `scripts/`, at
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
  `.claude.json`. When the user's own `.claude.json` trusts the repo's main
  checkout, it also marks that checkout and the worktree trusted, so no
  folder trust prompt appears. It copies nothing else from the user's. The
  theme comes from `settings.json`.
- `$HOME` is empty apart from, read-only, the nix profile
  (`~/.nix-profile`, `~/.local/state/nix/profiles`, `~/.config/nix`), the
  user's git config (`~/.gitconfig`, `~/.gitconfig.local`,
  `~/.gitignore_global`), `~/.claude/hooks` and the command itself, and,
  writable, the worktree, the git store, the config dir and the cache. Shell
  init files, `~/.ssh` and other repos are out of sight. `/run` holds only an
  empty, private `/run/user/<uid>`, plus, read-only, `/run/current-system`
  and the files that `/etc` links into `/run`, such as `resolv.conf` under
  systemd-resolved. `/tmp` is empty and private too, so no host socket in
  `/run` or `/tmp`, such as tmux, the system bus, journald, Docker or
  Kerberos, is reachable.
- Environment: only a fixed list of variables passes in, such as `PATH`,
  `HOME`, the terminal, locale and nix ones, and one credential, as
  `GH_TOKEN`: the value of the variable that `SANDBOX_TOKEN_VAR` names, which
  must end in `_ACCESS_TOKEN`, `PERSONAL_ACCESS_TOKEN` by default. `gh` and the user's `gh` credential
  helper push with it. `wrap` refuses to start when that variable is empty,
  and passes no token when `SANDBOX_TOKEN_VAR` is set but empty. The variable
  itself and other tokens in the user's environment stay out.
- Nix runs installed tools, but cannot evaluate or build: its store and
  database are read-only.
- It has its own process, IPC and user namespaces, so it cannot see or signal
  the user's processes.
- Network: its own namespace, with only loopback, so DNS does not resolve and
  abstract Unix sockets are its own. `wrap` runs `scripts/proxy` outside, and
  the proxy variables point clients at it through a socket. It tunnels HTTPS
  `CONNECT` to the hosts in `SANDBOX_HOSTS`, split by spaces: a name covers
  its subdomains, on port 443 unless written `<host>:<port>`. It refuses
  other hosts, other ports and plain HTTP. The default covers Claude's API,
  login and Remote Control (`anthropic.com`, `claude.ai`, `claude.com`),
  GitHub and the npm registry, which bun uses too, and leaves out telemetry
  hosts. `SANDBOX_HOSTS='*'` shares the host network instead, abstract Unix
  sockets included. The list limits where data can go, not what: a child can
  still push to or create anything its token allows on GitHub.

## Not here yet

Each of these is its own change:

- Cross-session messages: `SendMessage` from inside reaches no session.
  `/run/user/<uid>` and so the session sockets are hidden. Binding them would
  not be enough: a session publishes its inbox key in its config dir's
  `sessions/`, and refuses senders from another config dir. Each child is
  pid 2 in its namespace, so its default socket names would collide too;
  `claude --messaging-socket-path` can name its own.
- Memory caps: a per-session cgroup limit.
- A scope's own store for bare `bd`.

## Orchestrator

`wrap orchestrator <scope> <checkout> <config dir>` shares the home, `/run`,
environment, login and network rules above. In place of a worktree it gets:

- Writable: the scope's store and prompts,
  `~/.local/share/orchestrator/<scope>/`, except the store's `.beads/hooks`,
  `config.yaml` and `metadata.json`, and its trigger records,
  `~/.local/share/orchestrator/.triggers/<scope>/`.
- Read-only: the whole checkout it runs from, untracked files included, the
  other scopes' trigger records, and the git store of each repo under
  `~/code`, but not their working trees. A git config with credentials in a
  URL or a header shows redacted. Other scopes' stores and the worktrees are
  hidden.
- Tokens: each variable in `SANDBOX_TOKEN_VARS`, by name, and the first as
  `GH_TOKEN`.
- `SANDBOX_BROKER`: a command `wrap` serves next to the jail as `<command>
  serve <scope> <socket>`, reachable inside at `ORCHESTRATOR_BROKER`. The
  orchestrator skill's `scripts/broker` runs `scripts/child` on the host for
  that scope only.
