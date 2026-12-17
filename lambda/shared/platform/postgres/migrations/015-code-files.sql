CREATE TABLE code_file_heads (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  code_file_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, intent_id, code_file_id),
  FOREIGN KEY (project_id, intent_id) REFERENCES knowledge_intents
);
CREATE UNIQUE INDEX code_files_current_path ON code_file_heads(
  project_id, intent_id, (data->>'slotKey')
) WHERE COALESCE(data->>'supersededAt','')='';
CREATE TABLE code_file_versions (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  code_file_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, intent_id, code_file_id, revision),
  FOREIGN KEY (project_id, intent_id, code_file_id) REFERENCES code_file_heads
);
