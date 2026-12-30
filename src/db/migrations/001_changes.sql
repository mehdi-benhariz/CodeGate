CREATE TABLE repos (
  repo text PRIMARY KEY,
  synced_at timestamptz NOT NULL
);

CREATE TABLE changes (
  repo text NOT NULL REFERENCES repos ON DELETE CASCADE,
  sha text NOT NULL,
  title text NOT NULL,
  branch text,
  landed_at timestamptz NOT NULL,
  ai_assisted boolean NOT NULL,
  commits text[] NOT NULL,
  reverts text[] NOT NULL,
  PRIMARY KEY (repo, sha)
);

CREATE TABLE change_files (
  repo text NOT NULL,
  sha text NOT NULL,
  path text NOT NULL,
  added integer NOT NULL CHECK (added >= 0),
  rewritten integer NOT NULL CHECK (rewritten BETWEEN 0 AND added),
  PRIMARY KEY (repo, sha, path),
  FOREIGN KEY (repo, sha) REFERENCES changes ON DELETE CASCADE
);
