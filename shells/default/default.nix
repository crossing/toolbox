{ mkShell
, bash
, shellcheck
, shfmt
, jq
, sops
, age
, nixpkgs-fmt
, ...
}:

mkShell {
  packages = [
    bash
    shellcheck
    shfmt
    jq
    sops
    age
    nixpkgs-fmt
  ];

  shellHook = ''
    echo "toolbox: $(ls tools | tr '\n' ' ')"
  '';
}
