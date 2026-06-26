lint:
	node scripts/lint.mjs

publish: lint
	pnpm publish

.PHONY: lint publish
