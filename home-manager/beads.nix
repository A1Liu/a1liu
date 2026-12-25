{ config, lib, pkgs, ... }:

let
  storeDir = "${config.home.homeDirectory}/.local/share/beads";
  bd = pkgs.writeShellScriptBin "bd" ''
    export BEADS_DIR="''${BEADS_DIR:-${storeDir}/.beads}"
    export DO_NOT_TRACK=1
    n=''${GIT_CONFIG_COUNT:-0}
    export GIT_CONFIG_KEY_$n=beads.role GIT_CONFIG_VALUE_$n=maintainer GIT_CONFIG_COUNT=$((n + 1))
    exec ${pkgs.beads}/bin/bd "$@"
  '';
in
{
  home.packages = [ bd ];

  home.activation.beadsStore = lib.hm.dag.entryAfter ["writeBoundary"] ''
    run mkdir -p ${storeDir}
    run ${pkgs.coreutils}/bin/env -C ${storeDir} PATH="${pkgs.git}/bin:$PATH" DO_NOT_TRACK=1 \
      ${pkgs.beads}/bin/bd init \
      --init-if-missing --non-interactive --skip-agents --skip-hooks \
      --role maintainer --prefix task --quiet
  '';
}
