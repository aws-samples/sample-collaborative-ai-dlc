ALTER TABLE discussion_messages ADD COLUMN request_hash text;
ALTER TABLE discussions ADD CONSTRAINT discussions_scoped_identity UNIQUE(project_id,intent_id,discussion_id);
CREATE TABLE discussion_files (
  project_id text NOT NULL,
  intent_id text NOT NULL,
  discussion_id text NOT NULL,
  attachment_id text NOT NULL,
  version_id text NOT NULL,
  uploaded_by text NOT NULL REFERENCES platform_users,
  cleanup_after timestamptz,
  data jsonb NOT NULL,
  PRIMARY KEY (discussion_id,attachment_id),
  UNIQUE (discussion_id,attachment_id,version_id),
  FOREIGN KEY (project_id,intent_id,discussion_id) REFERENCES discussions(project_id,intent_id,discussion_id)
);
CREATE INDEX discussion_files_cleanup ON discussion_files(cleanup_after) WHERE cleanup_after IS NOT NULL;
CREATE TABLE discussion_file_links (
  discussion_id text NOT NULL,
  message_id text NOT NULL,
  attachment_id text NOT NULL,
  version_id text NOT NULL,
  PRIMARY KEY (discussion_id,message_id,attachment_id),
  FOREIGN KEY (discussion_id,message_id) REFERENCES discussion_messages,
  FOREIGN KEY (discussion_id,attachment_id,version_id) REFERENCES discussion_files(discussion_id,attachment_id,version_id)
);
CREATE TABLE discussion_artifact_links (
  discussion_id text NOT NULL,
  message_id text NOT NULL,
  project_id text NOT NULL,
  intent_id text NOT NULL,
  artifact_id text NOT NULL,
  version_id text NOT NULL,
  PRIMARY KEY (discussion_id,message_id,artifact_id,version_id),
  FOREIGN KEY (discussion_id,message_id) REFERENCES discussion_messages,
  FOREIGN KEY (project_id,intent_id,artifact_id,version_id) REFERENCES artifact_checkpoints
);
