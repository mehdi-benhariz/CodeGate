.PHONY: up down test live logs

up:
	docker compose up -d --build --wait
	@echo "Dashboard: http://127.0.0.1:3000   Proxy: http://127.0.0.1:4000"

down:
	docker compose down

test:
	npm run typecheck
	npm test

live:
	node scripts/live.ts

logs:
	docker compose logs -f api litellm
