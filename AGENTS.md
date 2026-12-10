# wtf-devconfigs

Shared oxlint presets (`oxlints/*.json`) and tsconfigs, published to npm.
Consumers extend a preset by path:
`"extends": ["./node_modules/wtf-devconfigs/oxlints/typescript.json"]`.

- `make lint` runs `oxfmt --check .` and `scripts/lint.mjs`, after `pnpm install --frozen-lockfile` if `package.json` or `pnpm-lock.yaml` is newer than `node_modules/.modules.yaml`. The script lints
  a clean and a bad fixture project per preset with
  `oxlint --type-aware --type-check`. The bad fixture has to report specific
  rules, so a broken `extends` or jsPlugin can't pass. `make format` formats.
- Don't run `make publish` / `pnpm publish` unless asked: it publishes to the
  public npm registry.
- oxlint 1.96 drops `env` and `ignorePatterns` from an extended config. That's
  why the presets set `env` in an `overrides` entry for `**/*`, which does
  carry over. Re-check this (`oxlint --print-config` isn't reliable here, so
  test by behaviour) before moving `env` back to the top level.
- jsPlugins (`eslint-plugin-n`) resolve from the preset file's location, so
  they must be in `dependencies`, not `devDependencies`. eslint-plugin-n's
  `eslint` peer is only used for types; `scripts/lint.mjs` skips it.
- Fixture projects need a real `node_modules` directory with a link per
  package. If `node_modules` is one symlink to another `node_modules`,
  tsgolint 7.0.2009 grows past 16GB on a one-file project and is OOM-killed.
- Projects using the presets need a `.gitignore` that ignores
  `node_modules`: oxlint finds what to skip through it.
- The `n/no-unsupported-features/*` rules need `engines.node` in the project's
  package.json. Without it, they flag hundreds of modern builtins.
