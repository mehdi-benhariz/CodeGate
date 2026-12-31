.PHONY: up migrate index down seed user demo demo-remove test test-db bench-ring live scan scan-others logs

up:
	docker compose up -d --wait clickhouse
	$(MAKE) migrate
	docker compose up -d --build --wait
	$(MAKE) index
	@echo "Dashboard: http://127.0.0.1:3000   Proxy: http://127.0.0.1:4000"

# Every statement in init.sql is safe to repeat.
migrate:
	docker compose exec -T clickhouse clickhouse-client -u codegate --password "$${CLICKHOUSE_PASSWORD:-codegate-local}" --multiquery < infra/clickhouse/init.sql

# Downloads the embedding model once, then indexes assets that have no chunks yet.
index:
	docker compose run --rm --no-deps migrate node src/db/admin.ts index

# Adds two demo users and three assets. Safe to repeat.
seed:
	docker compose run --rm --no-deps migrate node src/db/admin.ts seed

# make user NAME=sam TEAMS=payments,web
user:
	@docker compose run --rm --no-deps migrate node src/db/admin.ts user "$(NAME)" "$(TEAMS)"

# Adds the demo users and assets, plus 28 days of made-up usage in the repos demo/shop and demo/app. Safe to repeat.
demo: seed
	node scripts/demo.ts

# Removes the made-up usage, because it counts towards the totals on the dashboard.
demo-remove:
	docker compose exec -T clickhouse clickhouse-client -u codegate --password "$${CLICKHOUSE_PASSWORD:-codegate-local}" --query "DELETE FROM codegate.llm_requests WHERE repo IN ('demo/shop', 'demo/app')"
	docker compose exec -T postgres psql -U codegate -c "DELETE FROM repos WHERE repo IN ('demo/shop', 'demo/app')"

down:
	docker compose down

test:
	npm run typecheck
	npm test

# Uses temporary databases on the running Postgres. Takes about a minute.
test-db:
	node --test test-db/assets.ts test-db/jobs.ts
	node test-db/search-speed.ts
	node test-db/search-quality.ts

# Compares the ring with simpler ways to share jobs. Takes over a minute.
bench-ring:
	node test-db/ring-speed.ts

live:
	node scripts/live.ts

# Fails on a high or critical finding in the CodeGate image that has a fix.
scan:
	docker compose build -q api
	node scripts/scan.ts

# Reports on the images that CodeGate cannot patch. Takes a few minutes.
scan-others:
	node scripts/scan.ts --others

logs:
	docker compose logs -f api litellm
