-- Give existing accounts generation one and invalidate pre-version sessions.
UPDATE users SET body=jsonb_set(body,'{authVersion}','1') WHERE NOT body ? 'authVersion';
DELETE FROM sessions WHERE NOT body ? 'authVersion';
ALTER TABLE submissions ADD COLUMN status text GENERATED ALWAYS AS (body->>'status') STORED;
CREATE INDEX submissions_active_idx ON submissions (id) WHERE status IN ('queued','rendering','grading');
CREATE INDEX attempts_latest_idx ON attempts ("submissionId", "questionId", (revision::int) DESC);
CREATE TABLE requests (
  id text PRIMARY KEY,
  body jsonb NOT NULL CHECK (body->>'id'=id),
  "attemptId" text GENERATED ALWAYS AS (body->>'attemptId') STORED NOT NULL REFERENCES attempts(id)
);
CREATE INDEX requests_attempt_idx ON requests ("attemptId");
