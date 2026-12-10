BIN=node_modules/.bin

lint:
	$(BIN)/oxfmt --check .
	node scripts/lint.mjs

format:
	$(BIN)/oxfmt .

publish: lint
	pnpm publish

.PHONY: lint format publish
