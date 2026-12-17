CREATE TABLE influence_sources (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('question','steering')),
  source_key text NOT NULL,
  source_hash text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id,intent_id,source_kind,source_key,source_hash),
  FOREIGN KEY (project_id,intent_id) REFERENCES knowledge_intents,
  FOREIGN KEY (intent_id,source_key) REFERENCES process_records(execution_id,record_key)
);
CREATE TABLE artifact_influences (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  source_kind text NOT NULL,
  source_key text NOT NULL,
  source_hash text NOT NULL,
  target_id text NOT NULL,
  target_revision integer NOT NULL,
  target_hash text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id,intent_id,source_kind,source_key,source_hash,target_id,target_revision),
  FOREIGN KEY (project_id,intent_id,source_kind,source_key,source_hash) REFERENCES influence_sources,
  FOREIGN KEY (project_id,intent_id,target_id,target_revision)
    REFERENCES artifact_versions(project_id,intent_id,artifact_id,revision)
);
CREATE INDEX artifact_influences_by_target
  ON artifact_influences(project_id,intent_id,target_id,target_revision);
