CREATE TABLE space_access_requests (
  space_id text NOT NULL REFERENCES knowledge_projects,
  requester_id text NOT NULL REFERENCES platform_users,
  data jsonb NOT NULL,
  PRIMARY KEY (space_id, requester_id)
);
CREATE INDEX space_access_requests_by_user ON space_access_requests(requester_id, space_id);
