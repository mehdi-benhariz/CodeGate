CREATE TYPE job_state AS ENUM ('queued', 'running', 'done', 'failed');

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repo text NOT NULL,
  path text NOT NULL,
  base_sha text NOT NULL,
  head_sha text NOT NULL,
  analyzer text NOT NULL,
  state job_state NOT NULL DEFAULT 'queued',
  queued_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  owner text,
  lease_until timestamptz,
  finished_at timestamptz,
  result jsonb,
  error text,
  files_parsed integer,
  files_reused integer,
  UNIQUE (repo, base_sha, head_sha, analyzer),
  CHECK ((state = 'running') = (lease_until IS NOT NULL)),
  CHECK ((state = 'done') = (result IS NOT NULL)),
  CHECK ((state = 'failed') = (error IS NOT NULL))
);
CREATE INDEX ON jobs (queued_at) WHERE state IN ('queued', 'running');

CREATE TABLE workers (
  id text PRIMARY KEY,
  heartbeat_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON jobs TO codegate_api;
GRANT SELECT, UPDATE ON jobs TO codegate_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON workers TO codegate_worker;
