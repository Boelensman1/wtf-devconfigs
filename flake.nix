{
  description = "Milly IDE container image for wtf-devconfigs";

  inputs.milly-base.url = "git+https://github.com/wtflegal/milly2.git?dir=nix";

  outputs = { self, milly-base, ... }: {
    nixosConfigurations.container = milly-base.lib.mkMillyContainer {
      src = self;
      module = ./milly.nix;
    };
  };
}
