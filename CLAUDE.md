# CodeGate

Engineering rules for this repo, adapted from Lauren Tan's (@poteto) pstack principles and talks.

## Project facts

CodeGate tracks AI coding cost and code impact. The design and the next steps are in `docs/plan.md`.

Node 24 runs the TypeScript directly, so there is no build step. Write `.ts` in imports.

- `npm ci --ignore-scripts` installs dependencies.
- `make up` builds and starts the stack. `make down` stops it and keeps the data.
- `make test` runs the type check and the unit tests. It needs no Docker.
- `make live` checks the running stack end to end. It stops ClickHouse, Postgres and Ollama for a few seconds each, and kills one worker.
- `make test-db` checks permissions, the job queue, search speed and search quality on temporary databases. It needs the stack. `make bench-ring` compares ways to share jobs.
- `make seed` adds two demo users, `ana` and `ben`, with three assets. `make user NAME=sam TEAMS=payments,web` adds a user, or replaces their teams and token, and prints the token once. The token is also the user's LiteLLM key.
- `make demo` runs `make seed` and adds 28 days of made-up usage and history for `demo/shop` and `demo/app`. It counts towards the dashboard totals until `make demo-remove`.
- `make scan` builds the CodeGate image and fails on a high or critical finding that has a fix. `make scan-others` reports on the other images in about 2 minutes.
- `bin/cg-claude --model mock-sonnet` starts Claude Code through the proxy for free. Set `CLAUDE_BIN` if `claude` is not on the PATH. Set `CODEGATE_TOKEN` to a user token to record the cost under that user and to give Claude the asset tools.
- `bin/codegate analyze --repo <path> --base main` prints the impact report. Add `--json` for the full data, `--remote` to run it on a worker, or `--offline` to leave out AI cost and read past rework from git without the stack. Workers see only repos inside `REPOS_DIR`, an absolute path that defaults to this repo. Set it in `.env` and run `make up`.
- `bin/codegate sync --repo <path>` records the last 90 days of `main` with its rework. `bin/codegate changes --repo <path>` lists them with their AI cost. Both need the stack.

Forbidden imports are listed in an optional `codegate.json` in the analyzed repo: `{ "rules": [{ "name": "...", "from": "ui/**", "to": "db/**" }] }`.

`make up` runs `infra/clickhouse/init.sql` every time, so each statement in it must be safe to repeat. For Postgres, add a new numbered file to `src/db/migrations/` and never edit an applied one. Every new table that the API can read needs row-level security, or `make test-db` fails. The embedding model is pinned in `src/assets/embed.ts`. Changing it needs a migration that empties `chunks`, and `make up` then fills it again.

Never add a command here before it has run successfully.

## Before writing code

- Settle the core types and data structures first, then the logic.
- Design a new requirement as if it had been there from day one. Don't bolt it on.
- Remove dead code and redundant layers first, then build on the simpler base.
- When a design choice is costly to reverse, compare 2-3 small prototypes before committing.
- Read nearby code before adding a pattern. A pattern being common doesn't make it right.

## Writing code

- Make the smallest change that fully solves the problem. Prefer deleting to adding.
- Model the domain in one explicit structure, not in conditionals spread across files.
- Make invalid states unrepresentable. Derive types from the authoritative schema.
- Validate at the edges (CLI, config, network, external APIs). Keep internal logic pure and don't re-validate there.
- Make operations idempotent: a rerun after a partial failure reaches the same end state.
- Remove shared mutable state before reaching for locks or queues.
- Inline wrappers that have one caller. Keep mutable scope narrow.
- When replacing an API, migrate every caller and delete the old one in the same change.
- Comment only on constraints the code can't express. Never use a comment to justify a workaround.
- For repetitive edits, write a script or codemod.
- Prefer fewer, polished features to more rough ones.

## Fixing bugs

- Reproduce the bug first. If you can't, say what blocked you.
- Trace the symptom to the first place things went wrong and fix it there.
- After two failed fixes that share an assumption, stop, write the assumption down and test it directly.
- Label an untested explanation as a hypothesis.

## Verifying

- Check the real artifact: run it, read the output, inspect the diff. Compiling is not proof.
- Split work into small steps that each end in a state you can check.
- Test behavior users can observe, not implementation details.
- Before trusting a measurement, establish what limits it and that it measured the intended work.
- When reporting, separate what you ran and observed from what you assume. Include the evidence and name anything you skipped.

## Working autonomously

- Proceed on reversible work and show the result. Ask before anything irreversible, such as deleting data, force-pushing, publishing or deploying.
- Use a subagent for large, independent reading, such as an investigation across many files, and keep its summary in the main thread. Do reads, searches and checks that take a handful of tool calls directly.
- Give each parallel writer its own worktree.
- Don't automate a loop until its output is reliably good by hand.

## When corrected

Turn the correction into the strongest mechanism that fits, in this order:

1. A type, API or data model that makes the mistake impossible.
2. A lint rule, test or CI check. Confirm it fails on the bad case and passes on the good one.
3. A line in this file, only when the rule needs judgment.

When a rule here becomes enforced by tooling, delete it from this file.
