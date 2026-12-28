-- Existing accounts have no temporary deadline. Its presence enforces first-login change.
ALTER TABLE users
  ADD COLUMN display_name text NOT NULL DEFAULT '',
  ADD COLUMN temporary_password_expires_at timestamptz,
  ADD CONSTRAINT temporary_password_student_only CHECK (temporary_password_expires_at IS NULL OR role = 'student'),
  DROP CONSTRAINT users_username_check,
  ADD CONSTRAINT users_username_check CHECK (
    username COLLATE "C" ~ '^([a-z0-9_.-]{3,64}|[0-9]{1,64}|[a-z][0-9]|[0-9][a-z]|[㐀-䶿一-鿿𠀀-𪛟0-9]{2,64})$'
  );

-- Adding an existing user by identifier alone must never grant password reset rights.
ALTER TABLE memberships ADD COLUMN allow_password_reset boolean NOT NULL DEFAULT true;
