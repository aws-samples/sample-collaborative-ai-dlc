CREATE TABLE release_registry_versions (
  release_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  manifest_key text NOT NULL REFERENCES catalog_releases(manifest_key),
  data jsonb NOT NULL,
  digest text NOT NULL,
  historical_only boolean NOT NULL DEFAULT false,
  PRIMARY KEY (release_id, revision),
  CHECK (data->>'releaseId' = release_id),
  CHECK ((data->>'revision')::integer = revision),
  CHECK (data->>'manifestKey' = manifest_key)
);

CREATE TABLE release_channel_versions (
  channel text NOT NULL CHECK (channel IN ('stable', 'candidate', 'preview')),
  revision integer NOT NULL CHECK (revision > 0),
  data jsonb NOT NULL,
  digest text NOT NULL,
  historical_only boolean NOT NULL DEFAULT false,
  PRIMARY KEY (channel, revision),
  CHECK (data->>'channel' = channel),
  CHECK ((data->>'revision')::integer = revision)
);
