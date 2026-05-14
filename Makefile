.PHONY: build typecheck clean test install publish

build:
	npm run build

typecheck:
	npm run typecheck

clean:
	npm run clean

test: build
	node --test test/queue.test.mjs

install: build
	npm link

publish: clean build
	npm login && npm publish --access public
