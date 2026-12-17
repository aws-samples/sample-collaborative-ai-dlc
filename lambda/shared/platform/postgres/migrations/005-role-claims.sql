CREATE TABLE platform_role_claims (
  user_id text PRIMARY KEY REFERENCES platform_users,
  issuer text NOT NULL,
  issued_at bigint NOT NULL,
  roles jsonb NOT NULL CHECK (jsonb_typeof(roles) = 'array')
);
