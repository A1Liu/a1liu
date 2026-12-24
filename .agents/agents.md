# AGENTS.md

- `home-manager/agents/` is the machine-wide agent-config
  - Home-manager links `~/.claude/CLAUDE.md` to
    `home-manager/agents/agents.md`. Moving that file needs
    `home-manager/common.nix` updated, then `just switch` on every machine.
- `.agents/` is the config for agents working in this repo, and the source of
  truth for it. Tool-specific paths symlink here:
  - `AGENTS.md` links to `.agents/agents.md`. Claude Code, Codex and OpenCode
    read it. `.gemini/settings.json` points Gemini CLI at it.
  - `.agents/skills/<name>/SKILL.md` follows the
    [Agent Skills spec](https://agentskills.io/specification). Codex, OpenCode
    and Gemini CLI read `.agents/skills/` directly. `.claude/skills` links to it.
  - `.agents/agents/<name>.md` holds Claude Code subagents. `.claude/agents`
    links to it.
  - `.agents/workflows/<name>.js` holds Claude Code
    [dynamic workflows](https://code.claude.com/docs/en/workflows).
    `.claude/workflows` links to it.
- Edit `.agents/agents.md`, not `AGENTS.md`. Claude Code's Edit and Write
  tools refuse to write through an instructions symlink.
