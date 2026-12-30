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

CREATE USER IF NOT EXISTS grafana IDENTIFIED WITH sha256_password BY 'grafana-read-only' SETTINGS readonly = 2;
GRANT SELECT ON codegate.* TO grafana;
