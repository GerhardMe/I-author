{
  description = "Iauthor - private markdown writing app";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
        # what the app needs when it runs: in the dev shell, and in the image (Dockerfile)
        runtime = with pkgs; [
            nodejs_22
            git
            # pdf.ts runs lualatex inside a bubblewrap sandbox
            bubblewrap
            # PDF compilation: lualatex + the markdown package (+ house style
            # deps and pdfpages for fragment assembly, matching the
            # fundamentality toolbox)
            (pkgs.texlive.combine {
              # pinned nixpkgs uses the set-based texlive.combine API
              inherit (pkgs.texlive)
                scheme-medium
                markdown
                paralist
                parskip
                csvsimple
                gobble
                palatino
                microtype
                titlesec
                epigraph
                nextpage
                extsizes
                framed
                pdfpages
                pdfcol
                lettrine
                fancyhdr
                ;
            })
        ];
      in
      {
        packages.runtime = pkgs.buildEnv {
          name = "iauthor-runtime";
          paths = runtime ++ [ pkgs.bashInteractive pkgs.coreutils ];
          pathsToLink = [ "/bin" ];
        };
        devShells.default = pkgs.mkShell {
          packages = runtime ++ [ pkgs.pnpm pkgs.rclone ];
          shellHook = ''
            export PATH="$PWD/scripts:$PATH"
            echo "Iauthor dev shell"
            echo "  run        dev server on :4321"
            echo "  build      production build"
            echo "  deploy     push main; Forgejo builds it and puts it live"
            echo "  lualatex   pdf compiler (texlive, on PATH)"
          '';
        };
      });
}