.PHONY: up migrate down test live logs

up:
	docker compose up -d --wait clickhouse
	$(MAKE) migrate
	docker compose up -d --build --wait
	@echo "Dashboard: http://127.0.0.1:3000   Proxy: http://127.0.0.1:4000"

# Every statement in init.sql is safe to repeat.
migrate:
	docker compose exec -T clickhouse clickhouse-client -u codegate --password "$${CLICKHOUSE_PASSWORD:-codegate-local}" --multiquery < infra/clickhouse/init.sql

down:
	docker compose down

test:
	npm run typecheck
	npm test

live:
	node scripts/live.ts

logs:
	docker compose logs -f api litellm
