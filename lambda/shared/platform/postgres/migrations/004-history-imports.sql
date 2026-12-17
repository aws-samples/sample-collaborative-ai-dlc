CREATE TABLE history_imports (
  bundle_digest text PRIMARY KEY,
  identity_digest text NOT NULL,
  data jsonb NOT NULL
);
