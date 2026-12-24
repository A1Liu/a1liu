{ config, lib, pkgs, ... }:

# The VPS: a headless AlmaLinux box that runs Claude Code sessions in a tmux
# session (`claude remote-control`), as the unprivileged `aliu`. Agents work out
# of repos under ~/code, so this profile is the machine's whole toolchain. See
# SETUP.md for creating the user.
#
# Deliberately not in here:
# - the `claude` CLI, which installs and updates itself into ~/.local/bin
# - per-repo tooling (duckdb, pulumi, gcloud, ...), which belongs to each
#   repo's own shell.nix
{
  imports = [ ./common.nix ];

  home.username = "aliu";
  home.homeDirectory = "/home/aliu";
  aliu.repoDir = "/home/aliu/code/aliu";

  home.packages = with pkgs; [
    # CLI Tools
    git
    gh # Agents clone and push over https with this
    jq
    wget
    zsh

    # Programming languages
    nodejs_22
    pnpm

    # psql, for the test databases. The running cluster is the system postgres
    # under /var/lib/pgsql, which only `postgres` and root can administer.
    postgresql

    bubblewrap
    socat
    (writeShellScriptBin "memcap" ''
      limit="$1"
      shift
      exec systemd-run --user --scope --quiet --slice=claude.slice \
        -p MemoryMax="$limit" -- "$@"
    '')
  ];

  systemd.user.slices.claude = {
    Unit.Description = "Claude Code sessions";
    Slice = {
      MemoryHigh = "60%";
      MemoryMax = "70%";
    };
  };

  systemd.user.services.claude-remote-control = {
    Unit.Description = "Claude Code Remote Control server";
    Service = {
      Slice = "claude.slice";
      WorkingDirectory = config.aliu.repoDir;
      ExecStart = "${pkgs.zsh}/bin/zsh -ic 'exec ${config.home.homeDirectory}/.local/bin/claude remote-control'";
      Restart = "always";
      RestartSec = 30;
    };
    Install.WantedBy = [ "default.target" ];
  };

  # The shared tmux.conf wraps the shell in `reattach-to-user-namespace`, which
  # is MacOS-only. Last `set` wins, so this undoes it.
  programs.tmux.extraConfig = lib.mkAfter ''
    set -g default-command "$SHELL"
  '';
}
