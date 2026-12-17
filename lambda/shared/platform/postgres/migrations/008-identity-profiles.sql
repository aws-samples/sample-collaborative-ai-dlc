ALTER TABLE platform_users
  ADD COLUMN profile jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(profile) = 'object'),
  ADD COLUMN profile_issued_at bigint NOT NULL DEFAULT 0 CHECK (profile_issued_at >= 0);
