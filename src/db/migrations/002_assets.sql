GRANT SELECT, INSERT, UPDATE, DELETE ON repos, changes, change_files TO codegate_api;

CREATE TYPE asset_kind AS ENUM ('prompt', 'policy', 'doc');
CREATE TYPE asset_role AS ENUM ('viewer', 'editor', 'owner');

CREATE TABLE teams (
  id text PRIMARY KEY
);

CREATE TABLE users (
  id text PRIMARY KEY CHECK (id <> ''),
  token_hash text NOT NULL UNIQUE
);

CREATE TABLE memberships (
  user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  team_id text NOT NULL REFERENCES teams ON DELETE CASCADE,
  PRIMARY KEY (user_id, team_id)
);

CREATE TABLE assets (
  id uuid PRIMARY KEY,
  team_id text NOT NULL REFERENCES teams,
  kind asset_kind NOT NULL,
  name text NOT NULL,
  current_version integer NOT NULL DEFAULT 1 CHECK (current_version > 0)
);
CREATE INDEX ON assets (team_id);

CREATE TABLE asset_versions (
  asset_id uuid NOT NULL REFERENCES assets ON DELETE CASCADE,
  version integer NOT NULL,
  content text NOT NULL,
  sha256 text NOT NULL,
  created_by text NOT NULL DEFAULT current_setting('codegate.user_id') REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, version)
);

-- Only the current version of an asset has chunks.
CREATE TABLE chunks (
  asset_id uuid NOT NULL REFERENCES assets ON DELETE CASCADE,
  position integer NOT NULL,
  text text NOT NULL,
  tsv tsvector NOT NULL,
  PRIMARY KEY (asset_id, position)
);

CREATE TABLE grants (
  asset_id uuid NOT NULL REFERENCES assets ON DELETE CASCADE,
  team_id text NOT NULL REFERENCES teams ON DELETE CASCADE,
  role asset_role NOT NULL CHECK (role <> 'owner'),
  PRIMARY KEY (asset_id, team_id)
);
CREATE INDEX ON grants (team_id);

-- The API cannot read users, teams or memberships. It gets only these answers about the current user.
CREATE FUNCTION user_for_token(hash text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  RETURN (SELECT id FROM users WHERE token_hash = hash);

CREATE FUNCTION my_teams() RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
BEGIN ATOMIC
  SELECT team_id FROM memberships WHERE user_id = current_setting('codegate.user_id', true);
END;

CREATE FUNCTION my_assets() RETURNS TABLE (asset_id uuid, role asset_role)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
BEGIN ATOMIC
  SELECT access.id, max(access.role)
  FROM (
    SELECT a.id, 'owner'::asset_role AS role FROM assets a WHERE a.team_id IN (SELECT my_teams())
    UNION ALL
    SELECT g.asset_id, g.role FROM grants g WHERE g.team_id IN (SELECT my_teams())
  ) AS access
  GROUP BY access.id;
END;

REVOKE EXECUTE ON FUNCTION user_for_token(text), my_teams(), my_assets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_for_token(text), my_teams(), my_assets() TO codegate_api;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE asset_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE grants ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE (current_version) ON assets TO codegate_api;
CREATE POLICY read ON assets FOR SELECT USING (id IN (SELECT asset_id FROM my_assets()));
CREATE POLICY add ON assets FOR INSERT WITH CHECK (team_id IN (SELECT my_teams()));
CREATE POLICY edit ON assets FOR UPDATE USING (id IN (SELECT asset_id FROM my_assets() WHERE role >= 'editor'));

-- Versions are never changed. The author is always the current user, because the API cannot write that column.
GRANT SELECT, INSERT (asset_id, version, content, sha256) ON asset_versions TO codegate_api;
CREATE POLICY read ON asset_versions FOR SELECT USING (asset_id IN (SELECT asset_id FROM my_assets()));
CREATE POLICY add ON asset_versions FOR INSERT WITH CHECK (asset_id IN (SELECT asset_id FROM my_assets() WHERE role >= 'editor'));

GRANT SELECT, INSERT, DELETE ON chunks TO codegate_api;
CREATE POLICY read ON chunks FOR SELECT USING (asset_id IN (SELECT asset_id FROM my_assets()));
CREATE POLICY add ON chunks FOR INSERT WITH CHECK (asset_id IN (SELECT asset_id FROM my_assets() WHERE role >= 'editor'));
CREATE POLICY remove ON chunks FOR DELETE USING (asset_id IN (SELECT asset_id FROM my_assets() WHERE role >= 'editor'));

GRANT SELECT, INSERT, UPDATE (role), DELETE ON grants TO codegate_api;
CREATE POLICY share ON grants USING (asset_id IN (SELECT asset_id FROM my_assets() WHERE role = 'owner'));
