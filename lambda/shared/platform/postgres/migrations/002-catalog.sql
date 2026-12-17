CREATE TABLE library_blocks (
  tenant_id text NOT NULL,
  type text NOT NULL,
  block_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  digest text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (tenant_id, type, block_id, version)
);
CREATE TABLE library_workflows (
  tenant_id text NOT NULL,
  workflow_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  digest text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (tenant_id, workflow_id, version)
);
CREATE TABLE catalog_objects (
  object_key text PRIMARY KEY,
  digest text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  blob_ref text NOT NULL
);
CREATE TABLE catalog_releases (
  manifest_key text PRIMARY KEY REFERENCES catalog_objects(object_key),
  release_id text NOT NULL,
  importer_revision integer NOT NULL CHECK (importer_revision > 0),
  digest text NOT NULL,
  data jsonb NOT NULL
);
CREATE INDEX catalog_releases_by_id ON catalog_releases(release_id, importer_revision DESC);
