CREATE TABLE discussions (
  discussion_id text PRIMARY KEY,
  project_id text NOT NULL,
  intent_id text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  question_index integer NOT NULL DEFAULT -1,
  data jsonb NOT NULL,
  UNIQUE (project_id,intent_id,entity_type,entity_id,question_index),
  FOREIGN KEY (project_id,intent_id) REFERENCES knowledge_intents
);
CREATE INDEX discussions_scope ON discussions(project_id,intent_id,discussion_id);
CREATE TABLE discussion_messages (
  discussion_id text NOT NULL REFERENCES discussions,
  message_id text COLLATE "C" NOT NULL,
  created_at text COLLATE "C" NOT NULL,
  updated_at text COLLATE "C" NOT NULL,
  payload_hash text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (discussion_id,message_id)
);
CREATE INDEX discussion_messages_history ON discussion_messages(discussion_id,created_at,message_id);
CREATE INDEX discussion_messages_changes ON discussion_messages(discussion_id,updated_at,message_id);
CREATE TABLE discussion_reads (
  discussion_id text NOT NULL REFERENCES discussions,
  user_id text NOT NULL REFERENCES platform_users,
  last_read_at text COLLATE "C" NOT NULL,
  last_message_id text COLLATE "C" NOT NULL,
  PRIMARY KEY (discussion_id,user_id)
);
CREATE TABLE application_events (
  id text PRIMARY KEY,
  project_id text NOT NULL,
  intent_id text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  lease_id text,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  FOREIGN KEY (project_id,intent_id) REFERENCES knowledge_intents
);
CREATE INDEX application_events_pending ON application_events(created_at,id) WHERE delivered_at IS NULL;
