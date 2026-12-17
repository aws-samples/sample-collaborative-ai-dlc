CREATE TABLE artifact_derivations (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  artifact_id text NOT NULL,
  source_revision integer NOT NULL,
  source_hash text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, intent_id, artifact_id, source_revision),
  FOREIGN KEY (project_id, intent_id, artifact_id, source_revision)
    REFERENCES artifact_versions(project_id, intent_id, artifact_id, revision)
);

CREATE TABLE artifact_derived_nodes (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  artifact_id text NOT NULL,
  source_revision integer NOT NULL,
  node_id text NOT NULL,
  label text NOT NULL,
  slug text NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, intent_id, artifact_id, source_revision, label, position),
  FOREIGN KEY (project_id, intent_id, artifact_id, source_revision)
    REFERENCES artifact_derivations
);
CREATE INDEX artifact_derived_nodes_by_type
  ON artifact_derived_nodes(project_id, intent_id, label);

CREATE TABLE artifact_derived_citations (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  artifact_id text NOT NULL,
  source_revision integer NOT NULL,
  cited_type text NOT NULL,
  PRIMARY KEY (project_id, intent_id, artifact_id, source_revision, cited_type),
  FOREIGN KEY (project_id, intent_id, artifact_id, source_revision)
    REFERENCES artifact_derivations
);
CREATE INDEX artifact_derived_citations_by_type
  ON artifact_derived_citations(project_id, intent_id, cited_type);
CREATE INDEX artifact_heads_by_type
  ON artifact_heads(project_id, intent_id, (data->>'artifactType'));
