CREATE TABLE platform_users (
  user_id text PRIMARY KEY,
  issuer text NOT NULL,
  subject text NOT NULL,
  deletion jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, subject)
);

CREATE TABLE membership_scopes (space_id text PRIMARY KEY);
CREATE TABLE memberships (
  space_id text NOT NULL REFERENCES membership_scopes,
  user_id text NOT NULL REFERENCES platform_users,
  role text NOT NULL CHECK (role IN ('owner', 'member', 'viewer')),
  data jsonb NOT NULL,
  PRIMARY KEY (space_id, user_id)
);
CREATE INDEX memberships_by_user ON memberships(user_id, space_id);
CREATE TABLE membership_audits (
  change_id text PRIMARY KEY,
  space_id text,
  timestamp text NOT NULL,
  data jsonb NOT NULL
);
CREATE INDEX membership_audits_by_space ON membership_audits(space_id, timestamp DESC, change_id DESC);

CREATE TABLE executions (
  execution_id text PRIMARY KEY,
  project_id text NOT NULL,
  status text NOT NULL,
  started_at text NOT NULL,
  data jsonb NOT NULL
);
CREATE INDEX executions_by_project ON executions(project_id, status, started_at DESC, execution_id);
CREATE TABLE process_records (
  execution_id text NOT NULL REFERENCES executions ON DELETE CASCADE,
  record_key text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (execution_id, record_key)
);
CREATE TABLE auth_inventory_references (
  scope_key text NOT NULL,
  execution_id text NOT NULL REFERENCES executions ON DELETE CASCADE,
  PRIMARY KEY (scope_key, execution_id)
);
CREATE TABLE auth_scope_activity (
  scope_key text PRIMARY KEY,
  revision bigint NOT NULL DEFAULT 0
);
CREATE TABLE workflow_outbox (
  id text PRIMARY KEY,
  execution_id text NOT NULL REFERENCES executions,
  run_id text NOT NULL,
  signal_name text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  lease_id text,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX workflow_outbox_pending ON workflow_outbox(created_at) WHERE delivered_at IS NULL;

CREATE TABLE knowledge_projects (
  project_id text PRIMARY KEY,
  data jsonb NOT NULL
);
CREATE TABLE knowledge_intents (
  project_id text NOT NULL REFERENCES knowledge_projects,
  intent_id text NOT NULL UNIQUE,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, intent_id)
);
CREATE TABLE artifact_heads (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  artifact_id text NOT NULL,
  revision integer NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, intent_id, artifact_id),
  FOREIGN KEY (project_id, intent_id) REFERENCES knowledge_intents
);
CREATE TABLE artifact_versions (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  artifact_id text NOT NULL,
  revision integer NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (project_id, intent_id, artifact_id, revision),
  FOREIGN KEY (project_id, intent_id, artifact_id) REFERENCES artifact_heads
);
CREATE TABLE knowledge_edges (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  source_id text NOT NULL,
  target_id text NOT NULL,
  relation text NOT NULL,
  provenance jsonb NOT NULL,
  PRIMARY KEY (project_id, intent_id, source_id, target_id, relation),
  FOREIGN KEY (project_id, intent_id, source_id) REFERENCES artifact_heads(project_id, intent_id, artifact_id),
  FOREIGN KEY (project_id, intent_id, target_id) REFERENCES artifact_heads(project_id, intent_id, artifact_id)
);
CREATE INDEX knowledge_edges_target ON knowledge_edges(project_id, intent_id, target_id);

CREATE TABLE catalog_versions (
  tenant_id text NOT NULL,
  block_id text NOT NULL,
  version text NOT NULL,
  digest text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (tenant_id, block_id, version)
);
CREATE TABLE document_scopes (
  scope_id text PRIMARY KEY,
  deleted_at timestamptz
);
CREATE TABLE document_leases (
  document_id text PRIMARY KEY,
  scope_id text NOT NULL REFERENCES document_scopes,
  data jsonb NOT NULL
);
CREATE INDEX document_leases_scope ON document_leases(scope_id);
CREATE TABLE collaboration_members (id text PRIMARY KEY, data jsonb NOT NULL);

CREATE TABLE copilot_user_connections (
  user_id text PRIMARY KEY REFERENCES platform_users,
  connection_id text NOT NULL UNIQUE,
  revision integer NOT NULL,
  data jsonb NOT NULL
);
CREATE TABLE copilot_oauth_requests (
  state_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES platform_users,
  expires_at timestamptz NOT NULL,
  data jsonb NOT NULL
);

CREATE TABLE gateway_retirements (
  key text PRIMARY KEY,
  data jsonb NOT NULL,
  expires_at bigint NOT NULL
);
