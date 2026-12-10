BIN=node_modules/.bin
INSTALLED=node_modules/.modules.yaml

$(INSTALLED): package.json pnpm-lock.yaml
	pnpm install --frozen-lockfile
	touch $@

lint: $(INSTALLED)
	$(BIN)/oxfmt --check .
	node scripts/lint.mjs

format: $(INSTALLED)
	$(BIN)/oxfmt .

publish: lint
	pnpm publish

.PHONY: lint format publish
