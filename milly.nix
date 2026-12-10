# Milly IDE container for wtf-devconfigs (see milly2's nix/CHILD_REPOS.md).
{ ... }:

{
  milly.project = {
    enable = true;
    name = "wtf-devconfigs";

    source.git = {
      url = "https://github.com/Boelensman1/wtf-devconfigs.git";
      ref = "main";
    };

    startup.command = ''
      exec claude --dangerously-skip-permissions
    '';
  };

  # Node 24 and pnpm; project startup runs `pnpm install --frozen-lockfile`.
  milly.node.enable = true;

  milly.claude.enable = true;
  milly.claude.seedConfig = true;
  milly.codex.enable = true;
  milly.codex.seedConfig = true;

  milly.agentGuidance.extraMd = ''
    wtf-devconfigs in this container:
    - Shared ESLint and tsconfig presets, published to npm as `wtf-devconfigs`.
    - Check changes with `make lint`. Do not run `make publish`/`pnpm publish`
      unless the user asks: it publishes to the public npm registry.
  '';
}
