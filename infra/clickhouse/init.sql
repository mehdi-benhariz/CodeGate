CREATE DATABASE IF NOT EXISTS codegate;

CREATE TABLE IF NOT EXISTS codegate.llm_requests
(
    request_id String,
    ts DateTime64(3, 'UTC'),
    session_id String,
    user_id LowCardinality(String),
    team_id LowCardinality(String),
    repo LowCardinality(String),
    branch String,
    model LowCardinality(String),
    status Enum8('success' = 1, 'failure' = 2),
    input_tokens UInt32,
    output_tokens UInt32,
    cache_read_tokens UInt32,
    cache_write_tokens UInt32,
    cost_usd Float64,
    cost_known Bool,
    latency_ms UInt32
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (repo, ts, request_id);

ALTER TABLE codegate.llm_requests ADD COLUMN IF NOT EXISTS launch_id String AFTER session_id;

CREATE TABLE IF NOT EXISTS codegate.branch_switches
(
    launch_id String,
    at DateTime64(3, 'UTC'),
    branch String
)
ENGINE = ReplacingMergeTree
ORDER BY (launch_id, at);

-- A request belongs to the branch that was checked out when it was sent, not when Claude Code was started.
CREATE OR REPLACE VIEW codegate.requests AS
SELECT
    r.* EXCEPT (branch),
    if(s.launch_id = '', r.branch, s.branch) AS branch
FROM (SELECT * FROM codegate.llm_requests FINAL) AS r
ASOF LEFT JOIN (SELECT * FROM codegate.branch_switches FINAL) AS s
    ON r.launch_id = s.launch_id AND r.ts >= s.at
SETTINGS join_use_nulls = 0;

CREATE USER IF NOT EXISTS grafana IDENTIFIED WITH sha256_password BY 'grafana-read-only' SETTINGS readonly = 2;
GRANT SELECT ON codegate.* TO grafana;
