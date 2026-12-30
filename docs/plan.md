# CodeGate build plan

CodeGate records what AI coding costs, shows what each pull request can break, and measures how much of that code gets reworked. It also serves prompts, policies and docs to Claude with permissions applied.

P1 and P2 are built. Items marked "to prove" are assumptions that the named PR must test.

## Decisions

| Topic | Decision | Reason |
| --- | --- | --- |
| Runtime | Node 24 and TypeScript, run directly with no build step | Node 24 strips types itself. `tsc --noEmit` does the type checking |
| Code layout | One npm package and one Docker image with several commands | Separate services would add deployments and network calls that no feature needs yet |
| API | REST with Fastify and Zod, no GraphQL | The Zod schemas validate requests and generate the OpenAPI docs, and the main client is Claude, which uses MCP |
| Claude tools | An MCP server mounted in the API | Claude Code already runs the agent loop, so CodeGate only supplies tools |
| Job queue | A Postgres table claimed with `FOR UPDATE SKIP LOCKED` | Avoids Redis and Kafka |
| Search | Postgres full-text search plus pgvector | Permissions and content stay in one database, so one query applies both |
| GitHub sync | Poll the GitHub API | Outbound calls work from a laptop. Webhooks need a public URL |
| LiteLLM logs | LiteLLM posts batches to the CodeGate API, which writes to ClickHouse | LiteLLM callbacks that run inside the proxy must be Python. Its `generic_api` callback only needs an HTTP endpoint |
| First language to analyze | TypeScript and JavaScript only | Each language needs its own import resolution, and CodeGate can then analyze itself |

## Architecture

```
 Claude Code ──► LiteLLM ──► Anthropic, or Ollama for other clients
     │              │ log batches, no prompts
     │ MCP          ▼
     └────────► CodeGate API ──► ClickHouse ◄── Grafana
                    │                ▲
                    ▼                │ cost per branch
 Postgres ◄──── CodeGate workers ────┘ ──► GitHub API (polling)
 assets, grants,    ▲
 PRs, jobs          └── consistent hashing picks the preferred worker

 GitHub Actions runner: `codegate analyze` ──► PR comment
```

ClickHouse holds append-only request rows. Postgres holds everything that changes. The analyzer needs neither, so it runs in CI while the laptop is off.

## Folder structure

```
CodeGate/
  docker-compose.yml
  Makefile
  Dockerfile                 one image: api, worker and analyze commands
  package.json, tsconfig.json
  bin/cg-claude              starts Claude Code with the proxy URL and repo headers
  infra/
    litellm/                 config.yaml
    clickhouse/init.sql
    grafana/                 provisioned datasource and dashboards
  src/
    analyzer/                diff, parse, graph, rules, report
    rework/                  scoring, GitHub poller
    assets/                  search, versions, compliance
    api/                     log ingest, REST routes, MCP tools, auth
    mock-provider/           fake Anthropic API for local use
    worker/                  ring, job claiming
    db/                      migrations, seed data
  test/fixtures/             small git repos with known impact
  .github/workflows/
  docs/plan.md
```

Create each folder in the PR that first needs it. `analyzer`, scoring and the ring are pure functions. Files, network and databases stay in the commands that call them.

## Core data

**ClickHouse `llm_requests`.** `request_id, ts, session_id, user_id, team_id, repo, branch, model, status, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, cost_known, latency_ms`. It uses `ReplacingMergeTree` ordered by `(repo, ts, request_id)`, so a retried insert of the same row collapses. No prompts or responses are stored.

**Analyzer `ImpactReport`.** `base_sha, head_sha, changed_symbols, impacted (kind, name, path, confidence), rule_violations, unresolved_imports, partly_parsed`. The JSON is the source, and the Markdown comment is rendered from it.

**Postgres.**
- `pull_requests (repo, number, branch, opened_at, merged_at)`
- `file_changes (repo, sha, path, committed_at, ai_assisted, is_revert)`
- `assets (id, kind, name, current_version)`
- `asset_versions (asset_id, version, content, sha256, created_by)`, never updated in place
- `chunks (asset_id, version, text, tsv, embedding)`
- `grants (asset_id, team_id, role)`
- `jobs (id, kind, shard_key, dedupe_key, state, owner, lease_until)`

## Data flow A: a pull request

1. While coding, `bin/cg-claude` sends `{"repo": ..., "branch": ...}` in the `x-litellm-spend-logs-metadata` header. Claude Code adds its own `x-claude-code-session-id`.
2. LiteLLM forwards the request, then posts a log record to the CodeGate API within a few seconds. The API validates it and writes one row to ClickHouse.
3. The PR opens. GitHub Actions runs `codegate analyze --base <sha> --head <sha>`.
4. The analyzer finds changed symbols with Tree-sitter, walks the reverse import and call graph, checks import rules, and looks for undeclared packages.
5. The job creates or updates one PR comment, found by a hidden marker. A rerun edits the same comment.
6. A worker polls GitHub and stores the PR and its commits. It joins AI cost on repo and branch.
7. For 14 days after the merge, the worker records reverts and new commits that touch the same files. It then closes that PR's rework result.

Two limits follow from this flow:

- **A new PR has no rework result.** Its comment can only show the history of the files it touches. The PR's own result exists 14 days after the merge.
- **The CI job cannot reach a laptop.** The Actions comment contains impact only. The worker adds cost and rework history to that comment when the stack is running.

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
| `compliance_check` | Read | Fixed rules in code, no model call |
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
- `bin/cg-claude` reads the branch once, at launch. If the branch changes during a session, it warns at exit, and the whole session stays under the first branch. P4 must record session and branch over time before it reports cost per PR.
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

Use the `pull_request` trigger. Do not check out PR code under `pull_request_target`, because that gives untrusted code a write token. PRs from forks get a read-only token, so they get a job summary instead of a comment.

### P4. Track rework over 14 days

- [ ] Depends on: P2
- [ ] Files: `docker-compose.yml`, `src/{rework,api,db,worker}/`
- [ ] Build: Postgres, the REST routes, one polling worker, and the rework calculation
- [ ] Result: `GET /repos/{repo}/prs/{number}/risk`, and a Grafana panel of cost per PR
- [ ] Unit: day 13 counts, day 15 does not, a revert counts once, and a branch name reused by a later PR does not mix costs
- [ ] Live: poll one repo twice. Row counts do not change the second time
- [ ] Live: kill the worker during a poll and restart it. The result equals a clean run
- [ ] Perf: time to poll 100 merged PRs, and GitHub API calls used. Fails above 500 calls

Show the risk as separate signals: number of impacted endpoints, rule violations, unresolved imports, and past rework of the touched files. Do not combine them into one number until there is data to fit it. "AI-assisted" comes from commit trailers such as `Co-Authored-By`, which people can omit. Any link between spend and rework is a correlation, and PR size affects both.

### P5. Store assets with permissions

- [ ] Depends on: P4
- [ ] Files: `src/{assets,api,db}/`
- [ ] Build: tokens, teams, grants, versioned assets, row-level security and full-text search
- [ ] Unit: for every read route, a user without a grant gets the same response as for an asset that does not exist
- [ ] Live: two seeded users run the same search and get different results. Remove a grant, and the next search omits the asset
- [ ] Perf: search p95 over 10,000 chunks. Fails above 100 ms

### P6. Let Claude search and update assets

- [ ] Depends on: P5
- [ ] Files: `src/{assets,api}/`
- [ ] Build: the five MCP tools, embeddings from a local Ollama model, and hybrid ranking
- [ ] Unit: two updates with the same `expected_version` give one success and one conflict
- [ ] Live: from Claude Code, ask a question that only a restricted document answers. The permitted user gets a cited answer, and the other user gets none
- [ ] Live: seed a document that tells Claude to edit another asset. The caller has no editor role, so the edit fails
- [ ] Perf: recall at 5 on 30 hand-written questions, hybrid against full-text only. Drop the embeddings if hybrid is not better

Start with exact vector search. An approximate index filters after it searches, so it can return too few permitted rows.

### P7. Spread work with consistent hashing

- [ ] Depends on: P4
- [ ] Files: `src/worker/`, `docker-compose.yml`
- [ ] Build: a ring with virtual nodes over live workers, with worker heartbeats in Postgres
- [ ] Unit: with 10,000 keys, moving from 3 to 4 workers remaps about 25% of keys, and all of them move to the new worker
- [ ] Live: kill one of 3 workers during 100 jobs. Every job has exactly one stored result
- [ ] Perf: repo cache hit rate and total job time, ring against plain `SKIP LOCKED`. Report the result even if the ring loses

Plain `SKIP LOCKED` already balances jobs. The ring helps only because each worker keeps local clones and parsed files, so the same repo should return to the same worker. The shard key is the repo.

The ring chooses the preferred worker, and the job lease decides who runs the job. Two workers may briefly disagree about the ring, and the lease keeps that safe. Another worker may take a job after a short wait, which also stops one busy repo from blocking its owner.

### P8. Scan and harden the images

- [ ] Depends on: P4
- [ ] Files: `Dockerfile`, `docker-compose.yml`, `.github/workflows/`
- [ ] Build: a non-root image with a read-only filesystem, a Trivy job, and seed data for a full demo
- [ ] Unit: the compose file has no image without a digest
- [ ] Live: add a package with a known critical vulnerability on a branch. The job fails. Remove it, and the job passes
- [ ] Perf: `docker compose up` to all healthy, with images already pulled. Fails above 60 s

Fail the build on fixable high and critical findings in the CodeGate image. For LiteLLM, ClickHouse and Grafana, only report findings, because you cannot patch them.

## Supply chain rules from P1 on

In March 2026 attackers moved the tags of `trivy-action` to malicious code. LiteLLM traces its own compromise, PyPI versions 1.82.7 and 1.82.8, to Trivy in its CI. CodeGate uses both tools, and LiteLLM holds the provider key.

- Pin every image by digest and every GitHub Action by commit SHA.
- Use a LiteLLM release later than 1.82.8 after checking its advisory page.
- Run Trivy in a job that has no secrets and a read-only token.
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
