# CodeGate build plan

CodeGate records what AI coding costs, shows what each pull request can break, and measures how much of that code gets reworked. It also serves prompts, policies and docs to Claude with permissions applied.

P1 to P9 are built. These things are open:

- The pull request comment has never run on GitHub. It was only rehearsed locally. The test and scan jobs passed there on 2026-12-31, in 57 s together.
- No request has gone to a real model yet, because that needs an `ANTHROPIC_API_KEY`. All tests use the mock model.

Items marked "to prove" are assumptions that the named PR must test.

## Decisions

| Topic | Decision | Reason |
| --- | --- | --- |
| Runtime | Node 24 and TypeScript, run directly with no build step | Node 24 strips types itself. `tsc --noEmit` does the type checking |
| Code layout | One npm package and one Docker image with several commands | Separate services would add deployments and network calls that no feature needs yet |
| API | REST with Fastify and Zod, no GraphQL | The Zod schemas validate requests and generate the OpenAPI docs, and the main client is Claude, which uses MCP |
| Claude tools | An MCP server mounted in the API | Claude Code already runs the agent loop, so CodeGate only supplies tools |
| Job queue | A Postgres table claimed with `FOR UPDATE SKIP LOCKED` | Avoids Redis and Kafka |
| Search | Postgres full-text search plus pgvector | Permissions and content stay in one database, so one query applies both |
| Change history | Read from the local git clone with `codegate sync` | Needs no token, no polling and no public URL, and works for any git host |
| LiteLLM logs | LiteLLM posts batches to the CodeGate API, which writes to ClickHouse | LiteLLM callbacks that run inside the proxy must be Python. Its `generic_api` callback only needs an HTTP endpoint |
| Identity at the proxy | One LiteLLM key per user, which is the same token that opens the assets | The key decides who pays, so a header cannot claim another name. One token is easier to handle than two |
| First language to analyze | TypeScript and JavaScript only | Each language needs its own import resolution, and CodeGate can then analyze itself |

## Architecture

```
 Claude Code ──► LiteLLM ──► Anthropic, or Ollama for other clients
     │              │ log batches, no prompts
     │ MCP          ▼
     └────────► CodeGate API ──► ClickHouse ◄── Grafana
                    │                ▲
                    ▼                │ cost per branch
 Postgres ◄──── CodeGate workers ────┘
 changes, assets,   ▲
 grants, jobs       └── consistent hashing picks the preferred worker

 Laptop: `codegate sync` ──► git history ──► CodeGate API

 GitHub Actions runner: `codegate analyze` ──► PR comment
```

ClickHouse holds append-only request rows. Postgres holds everything that changes. The analyzer needs neither, so it runs in CI while the laptop is off. Workers run the same analyzer for `codegate analyze --remote`.

## Folder structure

```
CodeGate/
  docker-compose.yml
  Makefile
  Dockerfile                 one image: api, worker and analyze commands
  package.json, tsconfig.json
  bin/cg-claude              starts Claude Code with the proxy URL and repo headers
  bin/codegate               analyze, sync and changes commands
  infra/
    litellm/                 config.yaml
    clickhouse/init.sql
    grafana/                 provisioned datasource and dashboards
  src/
    analyzer/                diff, parse, graph, rules, report
    rework/                  git history, scoring, REST routes
    assets/                  search, versions, compliance
    api/                     log ingest, REST routes, MCP tools, auth
    mock-provider/           fake Anthropic API for local use
    worker/                  ring, job claiming
    db/                      migrations, seed data
  scripts/                   live check, image scan, demo data
  test/fixtures/             small git repos with known impact
  test-db/                   checks that need the running databases
  .github/workflows/         tests, image scan and pull request comment
  docs/plan.md
```

Create each folder in the PR that first needs it. `analyzer`, scoring and the ring are pure functions. Files, network and databases stay in the commands that call them.

## Core data

**ClickHouse `llm_requests`.** `request_id, ts, session_id, user_id, team_id, repo, branch, model, status, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, cost_known, latency_ms`. It uses `ReplacingMergeTree` ordered by `(repo, ts, request_id)`, so a retried insert of the same row collapses. No prompts or responses are stored.

**Analyzer `ImpactReport`.** `base_sha, head_sha, changed_symbols, impacted (kind, name, path, confidence), rule_violations, unresolved_imports, partly_parsed`. The JSON is the source, and the Markdown comment is rendered from it.

**Postgres.**
- `repos (repo, synced_at)`
- `changes (repo, sha, title, branch, landed_at, ai_assisted, commits, reverts)`
- `change_files (repo, sha, path, added, rewritten)`
- A separate database `litellm` holds the LiteLLM keys. LiteLLM's role has no rights in the CodeGate database
- `users (id, token_hash)`, `teams (id)`, `memberships (user_id, team_id)`
- `assets (id, team_id, kind, name, current_version)`
- `asset_versions (asset_id, version, content, sha256, created_by, created_at)`, never updated in place
- `chunks (asset_id, position, text, tsv, embedding)`, only for the current version
- `grants (asset_id, team_id, role)`
- `jobs (id, repo, path, base_sha, head_sha, analyzer, state, owner, lease_until, attempts, result, error)`
- `workers (id, heartbeat_at)`

## Data flow A: a pull request

1. While coding, `bin/cg-claude` sends `{"repo": ..., "branch": ...}` in the `x-litellm-spend-logs-metadata` header. Claude Code adds its own `x-claude-code-session-id`.
2. LiteLLM forwards the request, then posts a log record to the CodeGate API within a few seconds. The API validates it and writes one row to ClickHouse.
3. The PR opens. GitHub Actions runs `codegate analyze --offline --base <sha> --head <sha>`.
4. The analyzer finds changed symbols with Tree-sitter, walks the reverse import and call graph, checks import rules, and looks for undeclared packages.
5. The job creates or updates one PR comment, found by a hidden marker. A rerun edits the same comment.
6. After the merge, `codegate sync` reads the main branch from local git and sends each change to the API. A request counts towards the next merge of its branch.
7. For 14 days after a change lands, each sync updates how many of its lines were rewritten and whether it was reverted. Then its result is closed.

Two limits follow from this flow:

- **A new PR has no rework result.** Its comment can only show the history of the files it touches. The PR's own result exists 14 days after the merge.
- **The CI job cannot reach a laptop.** The Actions comment contains impact and past rework. Run `codegate analyze` on the laptop to see AI cost too.

## Data flow B: a permission-aware query

Example question: "Which retry policy applies to the payments service?"

1. Claude Code calls the MCP tool `search_assets(query, kind)` with the user's token.
2. The API resolves the token to a user and teams. The tool has no user or team parameter, so the model cannot ask as someone else.
3. The API opens a transaction and sets the user for Postgres row-level security. Every query in it sees only granted rows.
4. Full-text and vector searches each return ranked chunks. Reciprocal rank fusion merges the two lists.
5. The tool returns chunks with asset id, version and source. Claude answers with citations or calls another tool.

| Tool | Effect | Guard |
| --- | --- | --- |
| `search_assets` | Read | Row-level security |
| `list_versions` | Read | Row-level security |
| `download_artifact` | Read | Row-level security, size limit |
| `compliance_check` | Read | Fixed rules in code, no model call. Saving runs the same rules and refuses secrets and hidden text |
| `update_asset` | Creates a new version | Editor role, plus an `expected_version` that must match |

Row-level security means that a query with a missing filter returns nothing extra. The API must connect as a role that does not own the tables, because owners bypass it by default. Asset text is untrusted input to Claude, so a malicious document must never gain more than the caller's own rights.

## Landing order

```
P1 ─► P2 ─┬─► P3
          └─► P4 ─┬─► P5 ─► P6
                  ├─► P7
                  └─► P8
```

P1 and P2 form the vertical slice. P3 and P4 are independent of each other. P5, P7 and P8 each need only P4.

Every PR needs its unit, live and perf boxes checked. For perf, measure the baseline on the commit before the change. Where nothing exists before, the first measurement becomes the baseline.

### P1. Record one AI request and see its cost

- [x] Depends on: nothing
- [x] Files: `docker-compose.yml`, `Makefile`, `Dockerfile`, `package.json`, `tsconfig.json`, `infra/`, `bin/cg-claude`, `src/api/`
- [x] Build: LiteLLM, the TypeScript log ingest, ClickHouse and Grafana, with a mock model so that no API key is needed
- [x] Result: a Grafana table of cost by repo, branch and model
- [x] Unit: the ingest maps a saved LiteLLM payload to the expected row, including cache tokens, and rejects a malformed one
- [x] Live: send 3 mock requests on 2 branches. The dashboard shows exactly 3 requests under the right branches
- [x] Live: stop ClickHouse and send a request. The AI response still succeeds, and the API log names the lost request id
- [x] Live: post the same batch twice. The dashboard counts it once
- [x] Live: run one short Claude Code session through the proxy. Its rows share one session id
- [x] Perf: added latency at p95 over 200 mock requests, logging on against logging off. Fails above 20 ms
- [x] Finish: record the confirmed commands in `CLAUDE.md`

What P1 showed:
- LiteLLM's own mock has no price, a fixed id and no streaming. `src/mock-provider` replaces it with a fake Anthropic server.
- LiteLLM logs a cost of 0 when it has no price for a model. The `cost_known` column and a dashboard panel make those requests visible.
- LiteLLM did not resend a batch after a 503. Records from a ClickHouse outage are lost, and the API log names them.
- `prompt_tokens` includes cached tokens. The ingest subtracts them, so `input_tokens` means uncached input.
- Added latency at p95 was 0.2 ms (6.4 ms without logging, 6.6 ms with it, 200 requests each, one run). That is within the noise.

### P2. Report the impact of a local branch

- [x] Depends on: P1
- [x] Files: `package.json`, `src/analyzer/`, `test/fixtures/`
- [x] Build: `codegate analyze` for TypeScript and JavaScript repos, using the WebAssembly build of Tree-sitter, with imports first and direct calls second
- [x] Result: one Markdown report with impacted modules, endpoints and tests, plus the branch's AI cost when ClickHouse is reachable
- [x] Unit: fixture repos with known impact cover a renamed function, a deleted function, an import cycle, a `tsconfig` path alias, and a re-export through an `index.ts`
- [x] Live: analyze a real branch of one of your TypeScript repos and check every listed impact by hand. Record the false positives and the misses
- [x] Perf: wall time on a repo of about 1,000 TypeScript files. Fails above 30 s

Tree-sitter parses syntax and does not resolve names. Calls through interfaces, callbacks and computed properties will be missed, so each impact carries a confidence. The TypeScript compiler API would resolve more, but it handles only TypeScript and JavaScript. An import can be valid without a `package.json` entry, as with workspace packages and Node built-ins, so the report says "unresolved" and never "fake".

What P2 showed:
- An independent review found 8 wrong results that the tests and the compiler comparison had missed. The worst: a branch that only pointed an import at different code reported no change. The report now lists such symbols as "relinked". Each finding has a test in `test/analyzer-review.test.ts`.
- The analyzer's links were compared with the TypeScript compiler's own symbol resolution on three local repos with 296 source files. One real link was missed: two browser scripts that share a function through HTML script tags.
- Reading reports by hand found what the compiler comparison could not. A route registered with `app.post(...)` in its own statement must count as part of `app`, or tests that import `app` are missed.
- A 1,342-file repo takes 2.5 s (5 runs, 2.47 to 2.53 s). Parsing takes most of that time.

Known limits:
- A route is reported as written in its file, so `POST /` on a router mounted at `/battle` is not joined into `POST /battle`.
- `router.route('/x').get(handler)` counts as part of the router, not as an endpoint.
- Changing an imported JSON file, or a top-level statement such as `Object.assign(config, ...)`, does not reach the importers.
- `bin/cg-claude` checks the branch once a second, so a request sent within a second of a switch can count towards the wrong branch.
- `module.exports` is not followed by name. Its importers are marked "possible".
- Impacted services are not reported yet, because nothing in a repo says which files form a service.

**The vertical slice is complete here.** One coding session yields a cost row, a dashboard and an impact report.

### P3. Comment on a real GitHub PR

- [x] Depends on: P2
- [x] Files: `.github/workflows/`, `src/github/`, `src/analyzer/report.ts`
- [x] Build: a workflow that runs the tests and the analyzer, then writes one comment
- [x] Unit: rendering the same report twice gives identical Markdown
- [ ] Live: push twice to one PR. It has one comment, which shows the second commit
- [ ] Perf: total job time. Fails above 2 minutes
- [x] Rehearsal: on Linux, with no network and a stand-in for GitHub, two pushes give one comment that shows the second commit

Use the `pull_request` trigger. Do not check out PR code under `pull_request_target`, because that gives untrusted code a write token. PRs from forks get a read-only token, so they get a job summary instead of a comment.

The job cannot reach the stack, so the comment has no AI cost. It does show past rework, because `codegate analyze --offline` reads that from the git history of the base branch.

### P4. Track rework over 14 days

- [x] Depends on: P2
- [x] Files: `docker-compose.yml`, `src/{rework,api,db}/`, `bin/codegate`
- [x] Build: Postgres, the REST routes, `codegate sync`, `codegate changes` and the rework calculation
- [x] Result: each change on main with its rework and AI cost, and the past rework of touched files in the impact report
- [x] Unit: day 13 counts, day 15 does not, a moved file is not a rewrite, and a revert counts once
- [x] Live: record one history twice. The answers are identical
- [x] Live: a branch name reused by a later merge does not mix costs
- [x] Live: stop Postgres. The API answers 503 and still records AI cost
- [x] Perf: time to sync 100 changes. Fails above 30 s

Rework is the share of a change's added lines that were rewritten or deleted within 14 days, read from `git blame`. A change is one step of the main branch, so a merge counts once with everything it brought in. Lockfiles do not count.

What P4 showed:
- Counting later changes to the same file said nothing useful. In one real repo, 31 of 32 changes to the README had a follow-up. Counting rewritten lines separates real rework from additions.
- 494 changes from 90 days of the public trpc repo sync in 5.8 s (3 runs, 5.75 to 5.93 s).
- Reading local git needs no token, no polling worker and no webhook. A sync replaces the recorded history in one transaction, so a repeated sync or a rewritten history is safe.

Known limits:
- The branch name comes from the merge message. A squash merge or a fast-forward has none, so that change shows no AI cost.
- "AI-assisted" comes from commit trailers such as `Co-Authored-By`. People can leave them out.
- Rework is measured on the day of the sync. Run it again to update open windows.
- A sync keeps only the days it was asked for, 90 by default.
- ClickHouse being down and a branch with no requests both show as no cost. The API log tells them apart.

The impact report shows separate signals: impacted endpoints, rule violations, unresolved imports, and past rework of the touched files. Do not combine them into one number until there is data to fit it. Any link between spend and rework is a correlation, and the size of a change affects both.

### P5. Store assets with permissions

- [x] Depends on: P4
- [x] Files: `src/{assets,api,db}/`, `test-db/`
- [x] Build: users with tokens, teams, shares, versioned assets, row-level security and full-text search
- [x] Unit: for every asset route, a user without a share gets the same response as for an asset that does not exist
- [x] Unit: of ten updates with the same `expected_version`, one succeeds and nine get a conflict
- [x] Live: two seeded users run the same search and get different results. Remove a share, and the next search omits the asset
- [x] Perf: search p95 over 10,000 chunks. Fails above 100 ms

An asset belongs to one team. Its members can edit and share it. A share gives another team the viewer or editor role, and only the owning team can share, so access does not spread further.

Postgres enforces the permissions. The API connects as `codegate_api`, which owns no tables and cannot read users, teams or tokens. A separate `migrate` container holds the owner password and exits before the API starts.

What P5 showed:
- Search p95 was 38 ms over 10,000 chunks of about 1,000 characters (300 searches, one run, caller can read half of them).
- Under row-level security, Postgres read every chunk for each search. The full-text operator is not marked leakproof, so Postgres checks permissions first and cannot start from a text index. Search time therefore grows with the number of chunks, and no text index was added.

Known limits:
- Text search uses English word forms.
- There is no route to rename or delete an asset.
- The ingest token still protects cost and change history. Those are not split by user.

### P6. Let Claude search and update assets

- [x] Depends on: P5
- [x] Files: `src/assets/`, `bin/cg-claude`, `docker-compose.yml`, `test-db/`
- [x] Build: five MCP tools at `/mcp`, embeddings from a local Ollama model, and hybrid ranking
- [x] Unit: two updates with the same `expected_version` give one success and one conflict
- [x] Unit: a document tells Claude to edit another asset. The caller has no editor role, so the edit fails
- [x] Live: over MCP, a question in other words finds the policy for the permitted user and not for the other user
- [ ] Live: ask the same question in Claude Code with a real model, and check that the answer cites the policy
- [x] Perf: hybrid ranking beats text search on 30 hand-written questions

The search merges two rankings. Embeddings find an answer that uses other words. Full-text search finds exact names and error codes. Results that are not similar enough are dropped, so an unrelated question returns nothing.

What P6 showed. The test set is the 41 Markdown files that ship with Fastify (914 chunks) and 30 questions written before any search ran:

| Ranking | Answer in the top 5 |
| --- | --- |
| Text, every word must match (P5) | 1 of 30 |
| Text, any word may match | 12 of 30 |
| Embeddings, `nomic-embed-text` | 24 of 30 |
| Embeddings, `embeddinggemma` | 28 of 30 |
| `embeddinggemma` plus every-word text (used) | 28 of 30, and 27 with the 8-bit build used since P8 |

- The text half earns its place on exact names. For 15 names such as error codes, embeddings alone filled 65% of the top 5 with matching chunks, and the merged ranking 94%.
- The best score for 12 unrelated queries was 0.26, and the lowest score for a right answer was 0.31. The limit is 0.28. It was chosen on this same test set, so it may need to change for other content.
- Over 10,000 chunks, the database part of a search takes 22 ms at p95 (300 searches, one run). The search compares every chunk the caller may read, so no approximate index can hide a permitted result.
- The questions avoid the words of the docs on purpose, which is harder for text search than everyday queries.

Known limits:
- Without the embedding model, search and saving answer 503. Reading still works.
- Saving a long text takes seconds, because every chunk is embedded before it is stored.
- The compliance check uses fixed patterns. It catches known key formats and hidden characters, not every secret.
- Row-level security limits what a planted instruction can reach. It cannot stop Claude from misusing rights that the caller does have.

### P7. Spread work with consistent hashing

- [x] Depends on: P4
- [x] Files: `src/worker/`, `src/analyzer/run.ts`, `docker-compose.yml`, `bin/codegate`
- [x] Build: a job queue in Postgres, a ring with virtual nodes over live workers, and heartbeats
- [x] Result: `codegate analyze --remote` runs the analysis on one of three workers and prints the same report
- [x] Unit: with 10,000 keys, moving from 3 to 4 workers remaps about 25% of keys, and all of them move to the new worker
- [x] Live: kill one of 3 workers during 100 jobs. Every job has exactly one stored result
- [x] Perf: file reuse and total job time, ring against plain `SKIP LOCKED` and against a simpler rule

A job is one impact analysis of two commits. The same commits and the same analyzer code give the same job, so a repeated request returns the stored result.

The ring only suggests a worker. The lease in Postgres decides who runs a job. A worker first takes jobs of its own repos. After 2 seconds any idle worker may take a waiting job, which stops one busy repo from blocking its owner. A worker that dies loses its lease after 30 seconds, and its late answer is ignored. A job that stops 3 workers fails.

Workers read repos through a read-only mount of `REPOS_DIR`, at the same path as on the host. They need no clones. What stays in memory is the parse result of each file, keyed by its content. The workers use the role `codegate_worker`, which cannot read assets, users or change history.

What P7 showed, with 96 jobs over 12 repos of 150 files and 3 workers (average of 2 runs each):

| Rule | Burst, total time | Steady, time per job | Files reused |
| --- | --- | --- | --- |
| Plain `SKIP LOCKED` | 8.1 s | 1.85 s | 63 to 67% |
| Prefer repos already in memory | 5.5 s | 0.62 s | 78 to 87% |
| Ring, then repos already in memory (used) | 6.1 s | 0.75 s | 84 to 85% |

- The ring beats plain claiming. It does not beat the simpler rule, which needs no heartbeats and no list of workers. In these runs 3 workers could hold every repo in memory. The ring should help more when they cannot, which was not measured.
- The ring stays because trying consistent hashing is a goal of this project. To drop it, remove `ring.ts` and the `workers` table, and let every worker take every repo.

### P8. Scan and harden the images

- [x] Depends on: P4
- [x] Files: `Dockerfile`, `docker-compose.yml`, `scripts/scan.ts`, `scripts/demo.ts`, `test/images.test.ts`, `src/db/migrations/005_smaller_model.sql`
- [x] Build: a non-root image with a read-only filesystem, a Trivy scan, and seed data for a full demo
- [x] Build: the same scan as a GitHub Actions job, on every pull request and once a week
- [x] Unit: the compose file has no image without a digest, and no port that other computers can reach
- [x] Live: add a package with a known critical vulnerability. `make scan` fails. Remove it, and it passes
- [x] Live: the API, workers, mock provider, LiteLLM and Grafana run as a normal user, with no special rights and a read-only filesystem
- [x] Perf: `docker compose up` to all healthy, with images already pulled. Fails above 60 s

`make scan` fails on fixable high and critical findings in the CodeGate image. `make scan-others` only reports on the other images, because CodeGate cannot patch them. The scanner reads each image from a pipe. It gets no Docker socket, no network and no files of the host.

Postgres, ClickHouse and Ollama still start as root and only lose the right to gain new rights. The first two switch to a normal user by themselves.

What P8 showed:

- Trivy found a fixable high BusyBox flaw in the current Alpine image. The build now installs Alpine's updates. The CodeGate image has 0 high and 0 critical findings.
- The other images on 2026-12-31, as critical and high counts: ClickHouse 0 and 0, LiteLLM 0 and 1, Ollama 0 and 2, Grafana 0 and 98, Postgres with pgvector 2 and 123. One of the two critical ones has a fix, which needs a newer image.
- Start-up took 16 and 19 s after hardening, and 26 and 35 s before, on a computer with other work. A new install took 36 s. It also downloads a Grafana plugin of 130 MB and the embedding model of 340 MB.
- The first run of the real Ollama container was too slow to use. Docker has no GPU on a Mac, and the default build of the model has no fast path on this processor. The 8-bit build embeds 4 long chunks in 0.37 s instead of 8.7 s, and a query in 33 ms instead of 174 ms. It answers 27 of the 30 test questions instead of 28.
- Ollama also starts a thread on every core. On a busy computer one query then took 4 to 5 s, so CodeGate asks for half the cores.
- A worker can read every file inside `REPOS_DIR`, including a `.env` file. It has no use for them, so keep secrets out of that folder where you can.

### P9. Show cost per person

- [x] Depends on: P5, P8
- [x] Files: `src/db/proxy-key.ts`, `src/db/admin.ts`, `src/db/migrate.ts`, `bin/cg-claude`, `docker-compose.yml`, `infra/litellm/`, `infra/grafana/`
- [x] Build: `make user` and `make seed` give each user a LiteLLM key, and the dashboard has a table "Cost by person"
- [x] Unit: `bin/cg-claude` signs in with the personal token, or with the shared key when there is none
- [x] Unit: LiteLLM's database role can read no CodeGate table
- [x] Live: the requests of two users count under the right user
- [x] Live: a replaced token is refused at once, and a user's key cannot create other keys
- [x] Perf: `make down` and `make up`. Fails above 60 s

What P9 showed:

- `make up` after `make down` took 24 s. LiteLLM created its 104 tables on the first start, and the upgrade of a running stack also took 24 s.
- LiteLLM remembers a key for 60 s. In a longer Postgres outage it refuses personal keys with 503, while the shared key keeps working. Seven seconds after Postgres was back, personal keys worked again.
- The LiteLLM setting `allow_requests_on_db_unavailable` would avoid that, but in a test it let a made-up key through, even after the database was back. It stays off.
- LiteLLM accepts only keys that start with `sk-` and have at least 16 characters, so tokens now start with `sk-cg_`. A token from before P9 has no LiteLLM key. Run `make user` again for that user.
- LiteLLM sees each token, because it is the key. Someone who controls the LiteLLM container could therefore also read the assets of its users.
- Cost per team is not reported, because a user can be in several teams.

## Supply chain rules from P1 on

In March 2026 attackers moved the tags of `trivy-action` to malicious code. LiteLLM traces its own compromise, PyPI versions 1.82.7 and 1.82.8, to Trivy in its CI. CodeGate uses both tools, and LiteLLM holds the provider key.

- Pin every image by digest and every GitHub Action by commit SHA.
- Use a LiteLLM release later than 1.82.8 after checking its advisory page.
- Run Trivy in a job that has no secrets and a read-only token.
- Before changing the Trivy digest in `scripts/scan.ts`, read its advisory page and check the signature: `cosign verify --certificate-identity-regexp '^https://github\.com/aquasecurity/trivy/' --certificate-oidc-issuer https://token.actions.githubusercontent.com docker.io/aquasec/trivy@<digest>`. Versions 0.69.4 to 0.69.6 were malicious.
- Give the proxy its own Anthropic key with a low spend limit.
- Bind all ports to `127.0.0.1`.

## Which tools can use the proxy

| Tool | Status |
| --- | --- |
| Claude Code | Supported through `ANTHROPIC_BASE_URL`. Anthropic does not support sending it to non-Claude models through a gateway |
| Ollama models | Works for clients that let you set an OpenAI-compatible URL |
| Copilot in VS Code | Chat can use a custom endpoint. Inline completions are unconfirmed |
| Cursor | Partial. The URL override applies to all models, and users report that Tab ignores it |

Cost totals therefore cover proxied traffic only, and the dashboard must say so. Start with Claude Code.

A gateway key bills Claude Code per token and does not use a Claude subscription. Setting only the base URL keeps the subscription login, but LiteLLM must then forward the `Authorization` header. P1 starts with the mock model, so this choice can wait.

## Sources

- [Claude Code gateways](https://code.claude.com/docs/en/llm-gateway) and [gateway compatibility](https://code.claude.com/docs/en/llm-gateway-protocol)
- [LiteLLM request headers](https://docs.litellm.ai/docs/proxy/request_headers), [logging payload](https://docs.litellm.ai/docs/proxy/logging_spec) and [HTTP log callback](https://docs.litellm.ai/docs/observability/generic_api)
- [LiteLLM security update, March 2026](https://docs.litellm.ai/blog/security-update-march-2026) and [Snyk's analysis](https://snyk.io/articles/poisoned-security-scanner-backdooring-litellm)
- [VS Code model providers](https://code.visualstudio.com/docs/agent-customization/model-providers)
- [Cursor forum on the URL override](https://forum.cursor.com/t/cursor-managed-models-are-routed-through-override-openai-base-url/169088.md)
