CREATE TABLE project_knowledge (
  project_id text NOT NULL REFERENCES knowledge_projects,
  kind text NOT NULL CHECK (kind IN ('TeamKnowledge', 'LearningRule')),
  record_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  digest text NOT NULL,
  request_hash text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, kind, record_id)
);
CREATE TABLE project_knowledge_versions (
  project_id text NOT NULL,
  kind text NOT NULL,
  record_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  digest text NOT NULL,
  request_hash text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, kind, record_id, revision),
  FOREIGN KEY (project_id, kind, record_id) REFERENCES project_knowledge
);
