# AGENTS.md

- `home-manager/agents/` is the machine-wide agent-config
  - Home-manager links `~/.claude/CLAUDE.md` to
    `home-manager/agents/agents.md`. Moving that file needs
    `home-manager/common.nix` updated, then `just switch` on every machine.
- `.agents/` is the config for agents working in this repo, and the source of
  truth for it. Tool-specific paths symlink here:
  - `AGENTS.md` links to `.agents/agents.md`.
  - `.agents/skills/<name>/SKILL.md` follows the
    [Agent Skills spec](https://agentskills.io/specification).
    `.claude/skills` links to it.
  - `.agents/agents/<name>.md` holds Claude Code subagents. `.claude/agents`
    links to it.
  - `.agents/workflows/<name>.js` holds Claude Code
    [dynamic workflows](https://code.claude.com/docs/en/workflows).
    `.claude/workflows` links to it.
- In skill and brief markdown, name the script to run, when to run it, and
  what to do next. Do not restate what its usage, output or errors already
  say.
- Edit `.agents/agents.md`, not `AGENTS.md`. Claude Code's Edit and Write
  tools refuse to write through an instructions symlink.
