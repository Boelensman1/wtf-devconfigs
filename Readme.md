# wtf-devconfigs

Shared tsconfig and oxlint presets, plus a suggested oxfmt config.

```
pnpm add -D wtf-devconfigs oxlint oxlint-tsgolint oxfmt
```

`oxlint` and `oxlint-tsgolint` are peer dependencies. `eslint-plugin-n` comes
with this package: oxlint resolves the presets' `jsPlugins` from the preset
file, so projects don't declare it.

# Tsconfigs

node

```
{
  "extends": "wtf-devconfigs/tsconfigs/node/tsconfig.json",
  "include": ["src/**/*", "test/**/*"],
  "compilerOptions": {
    "noEmit": true
  }
}
```

vite+react

```

{
  "extends": "wtf-devconfigs/tsconfigs/vite/tsconfig.json",
  "include": ["lib", "vite.config.ts"],
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "~/*": ["lib/*"]
    }
  }
}
```

# Oxlint

Two presets, ported from the ESLint configs in wtf-devconfigs 0.5:

- `oxlints/typescript.json`: Node projects. ESLint recommended,
  typescript-eslint recommendedTypeChecked and stylisticTypeChecked,
  eslint-plugin-n recommended-module, `no-undef`, `no-useless-rename`, and
  `no-unused-vars` ignoring names that start with `_`.
- `oxlints/vite-react.json`: Vite + React projects. The same TypeScript base
  without the node rules, with browser globals, `no-console`,
  eslint-plugin-react recommended and jsx-runtime, react-hooks recommended
  (including the React Compiler rules) and `react/only-export-components`.

`.oxlintrc.json`:

```
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "extends": ["./node_modules/wtf-devconfigs/oxlints/typescript.json"],
  "ignorePatterns": ["build/**"],
  "rules": {}
}
```

Use `oxlints/vite-react.json` and `"ignorePatterns": ["dist/**", "build/**"]`
for a Vite project.

The presets turn on type-aware rules (`options.typeAware`). Run oxlint with
`--type-check` as well, so tsgolint type-checks the project in place of
`tsc --noEmit`:

```
oxlint --type-aware --type-check .
```

## What carries over through `extends`

oxlint 1.96 merges `rules`, `plugins`, `jsPlugins`, `categories`, `overrides`
and `options` from an extended config. It does not merge these, so set them in
the project's own config:

- `ignorePatterns`: build output is not ignored unless the project ignores it.
- `env`: a top-level `env` in an extended config is dropped. The presets set
  their globals (`node` or `browser`) through an `overrides` entry for `**/*`,
  which does carry over. A project can add its own `env` as usual.
- `settings` and `globals`: the presets set neither.
- `$schema`.

The `n/no-unsupported-features/*` rules check against `engines.node` in
package.json. Set it, or they report modern syntax and builtins as unsupported.

## Rules not ported from the ESLint configs

- `n/process-exit-as-throw`: only changes ESLint's code-path analysis and
  never reports anything by itself.
- `no-octal`, `no-dupe-args`: strict mode already makes these errors.
- `react/prop-types`, `react/jsx-uses-vars`, `react/no-deprecated`,
  `react-hooks/config`, `react-hooks/gating`: oxlint does not support them
  (`no-unused-vars` already sees variables used in JSX).
- `react` `settings.version: 'detect'`: not needed by oxlint.

`no-undef` and `typescript/prefer-optional-chain` are in oxlint's nursery
category, but they are enabled by name, so they run.

# Oxfmt

oxfmt has no `extends`, so copy this `.oxfmtrc.json` into the project:

```
{
  "$schema": "./node_modules/oxfmt/configuration_schema.json",
  "semi": false,
  "singleQuote": true,
  "trailingComma": "all",
  "arrowParens": "always",
  "printWidth": 80,
  "sortPackageJson": false
}
```

# Makefile

```
BIN=node_modules/.bin

lint:
	$(BIN)/oxfmt --check .
	$(BIN)/oxlint --type-aware --type-check .

format:
	$(BIN)/oxfmt .

.PHONY: lint format
```
