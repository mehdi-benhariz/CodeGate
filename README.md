# CodeGate

CodeGate shows what AI coding costs, what each pull request can break, and how much of the merged code gets rewritten within 14 days. It runs on your own computer with Docker.

> **This is a learning project.** I built it to test [pstack](https://github.com/cursor/plugins/tree/main/pstack), a set of engineering skills for AI coding agents. It is not meant for production use.

- **AI cost by repo, branch, model and person.** Claude Code runs through a local [LiteLLM](https://docs.litellm.ai) proxy, and a Grafana dashboard shows the spend. Prompts and responses are not stored.
- **Impact reports.** For TypeScript and JavaScript repos, `codegate analyze` lists the endpoints, pages, tests and other code that a branch may affect. It also flags forbidden imports and undeclared packages.
- **Rework tracking.** `codegate sync` reads the git history and measures how many of each change's added lines were rewritten or deleted within 14 days.
- **Shared prompts, policies and docs.** Claude can search and update them over MCP. Postgres row-level security limits each user to what their teams may see.

## Try the impact report

This needs only Git and Node 24 or later. It needs no Docker and no API key.

```sh
git clone https://github.com/mehdi-benhariz/CodeGate.git
cd CodeGate
npm ci --ignore-scripts
bin/codegate analyze --offline --base 339b2ea --head 80d24d5
```

This reports on one of CodeGate's own changes. Part of the output:

```md
Compared `339b2ea0` with `80d24d5c`. 62 symbols changed in 21 code files.

May affect 13 endpoints, 0 pages, 4 test files and 14 other symbols in 8 files.

### Endpoints

- **changed** `ALL /mcp` in `src/assets/mcp.ts`
- **likely** `GET /assets` in `src/assets/routes.ts`, through `Search`
- **possible** `GET /healthz` in `src/api/server.ts`, through `buildServer`

### Tests to run

- **changed** `test/chunk.test.ts`
- **likely** `test/ingest.test.ts`, through `buildServer`
```

"Likely" means every step from the change is a direct reference. "Possible" means at least one step is a guess.

To analyze your own project, run this from the CodeGate folder:

```sh
bin/codegate analyze --offline --repo /path/to/your/repo --base main
```

## Run the full stack

You also need Docker with Compose, and Make.

```sh
make up      # build and start everything
make demo    # optional: add demo users, assets and 28 days of made-up usage
```

The first start downloads the images, a 130 MB Grafana plugin and a 340 MB embedding model. When it finishes, open the dashboard at <http://127.0.0.1:3000>.

Then start Claude Code through the proxy from inside any git repo. The mock model costs nothing and needs no API key:

```sh
/path/to/CodeGate/bin/cg-claude --model mock-sonnet
```

The mock model only returns placeholder answers. To use real Claude models, put `ANTHROPIC_API_KEY=...` in `.env` and run `make up` again. That bills your Anthropic account per token, so use a key with a low spend limit.

`make demo-remove` deletes the made-up usage. `make down` stops the stack and keeps the data.

### Give each person a token

`make user NAME=sam TEAMS=payments,web` adds a user and prints a token once. Run it again to replace the token or the teams. `make demo` creates two users: `ana` in team `payments` and `ben` in team `web`.

```sh
CODEGATE_TOKEN=sk-demo-ana-local bin/cg-claude --model mock-sonnet
```

The token does two things:

- **Cost:** it is the person's own LiteLLM key, so the dashboard shows their cost under their name. Without a token, `cg-claude` uses the shared key, and the cost appears as `(shared key)`.
- **Shared assets:** it gives Claude that person's access to prompts, policies and docs. Claude needs a real model to use them, because the mock model never calls a tool.

## Commands

| Command | What it does |
| --- | --- |
| `bin/cg-claude` | Starts Claude Code through the proxy and records the repo and branch |
| `bin/codegate analyze` | Reports what a branch affects. `--json` prints the full data, and `--remote` runs it on a worker |
| `bin/codegate sync` | Records the last 90 days of `main` with its rework |
| `bin/codegate changes` | Lists the recorded changes with their rework and AI cost |
| `make test` | Runs the type check and unit tests, without Docker |
| `make test-db` | Checks permissions, the job queue and search on temporary databases |
| `make live` | Checks the running stack end to end. It stops some services for a few seconds |
| `make scan` | Scans the CodeGate image for known vulnerabilities |

Workers see only repos inside `REPOS_DIR`, which defaults to the CodeGate folder. To use `--remote` on other repos, set it to an absolute path in `.env` and run `make up`.

### Forbid imports

Add a `codegate.json` to the repo you analyze. The report then lists every import that newly breaks a rule:

```json
{ "rules": [{ "name": "UI must not use the database", "from": "ui/**", "to": "db/**" }] }
```

### Comment on pull requests

The `impact` job in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) is set up to post the report as one pull request comment and update it on every push. Pull requests from forks get a job summary instead.

## How it works

```
 Claude Code ──► LiteLLM ──► Anthropic
     │              │ request logs, no prompts
     │ MCP          ▼
     └────────► CodeGate API ──► ClickHouse ──► Grafana
                    │
                    ▼
                Postgres ◄──── 3 workers
                changes, assets, permissions, jobs, LiteLLM keys
```

The analyzer parses code with Tree-sitter and follows imports and direct calls. Workers share analysis jobs through a Postgres queue, and consistent hashing sends each repo to the worker that likely has it in memory.

[`docs/plan.md`](docs/plan.md) has the design decisions, the measurements and the known limits of each part.

## Current limits

- Only traffic through the proxy is counted.
- Anyone on the computer can still use the shared key, so cost per person relies on people using their own token.
- If Postgres is down for more than a minute, personal tokens are refused until it is back. The shared key keeps working.
- Only the mock model has been tested. No request has gone to a real Claude model yet.
- The test and scan jobs pass on GitHub. The pull request comment has only been rehearsed locally.
- The analyzer misses calls through interfaces, callbacks and computed properties.
- CodeGate is built for local use. Every port is bound to `127.0.0.1`, and the default passwords in `docker-compose.yml` are public.
