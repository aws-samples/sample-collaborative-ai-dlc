ALTER TABLE artifact_heads ADD CONSTRAINT artifact_logical_key_size
  CHECK (octet_length(data->>'logicalKey') <= 2048);
CREATE UNIQUE INDEX artifact_heads_logical_key
  ON artifact_heads(project_id,intent_id,(data->>'logicalKey'))
  WHERE data->>'logicalKey' IS NOT NULL;
CREATE INDEX artifact_heads_authored_id
  ON artifact_heads(project_id,intent_id,(data->>'id'));
CREATE TABLE artifact_checkpoints (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  artifact_id text NOT NULL,
  version_id text NOT NULL,
  snapshot_hash text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id,intent_id,artifact_id,version_id),
  FOREIGN KEY (project_id,intent_id,artifact_id) REFERENCES artifact_heads
);
