-- Application retirement retains a blocked identity tombstone and can resume
-- removing access. Older hosts must not cancel an activated retirement.
CREATE INDEX membership_audits_user_retirement
  ON membership_audits ((data->>'userDeletionOperationId'))
  WHERE data ? 'userDeletionOperationId';
