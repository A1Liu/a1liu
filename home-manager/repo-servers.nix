{ config, pkgs, ... }:

{
  home.packages = [
    (pkgs.writeShellApplication {
      name = "repo-servers";
      runtimeInputs = with pkgs; [ gnugrep gnused jq tmux ];
      text = ''
        orchestrator_repo=${baseNameOf config.aliu.repoDir}
      '' + builtins.readFile ./repo-servers.sh;
    })
  ];
}
