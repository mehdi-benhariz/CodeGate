CREATE EXTENSION vector;

-- The Postgres image moved from Alpine to Debian, which sorts text differently, so existing text indexes must be rebuilt.
REINDEX TABLE repos;
REINDEX TABLE changes;
REINDEX TABLE change_files;
REINDEX TABLE teams;
REINDEX TABLE users;
REINDEX TABLE memberships;
REINDEX TABLE assets;
REINDEX TABLE grants;

-- `admin index` rebuilds the chunks of every asset that has none.
DELETE FROM chunks;
ALTER TABLE chunks ADD COLUMN embedding halfvec(768) NOT NULL;
