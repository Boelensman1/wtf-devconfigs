BIN=node_modules/.bin

install:
	pnpm install --frozen-lockfile

lint: install
	$(BIN)/oxfmt --check .
	node scripts/lint.mjs

format: install
	$(BIN)/oxfmt .

publish: lint
	pnpm publish

.PHONY: install lint format publish
