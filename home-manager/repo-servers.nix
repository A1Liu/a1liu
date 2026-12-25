{ pkgs, ... }:

{
  home.packages = [
    (pkgs.writeShellApplication {
      name = "repo-servers";
      runtimeInputs = with pkgs; [ gnugrep gnused jq tmux ];
      text = builtins.readFile ./repo-servers.sh;
    })
  ];
}
