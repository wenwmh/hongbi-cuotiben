-- The request ID identifies one user operation, not the uploaded file content.
ALTER TABLE batches ADD COLUMN request_id text, ADD COLUMN request_fingerprint text;
ALTER TABLE submissions ADD COLUMN request_id text, ADD COLUMN request_fingerprint text;
CREATE UNIQUE INDEX batches_owner_request_id ON batches(owner_id, request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX submissions_batch_request_id ON submissions(batch_id, request_id) WHERE request_id IS NOT NULL;
ALTER TABLE submissions ADD COLUMN processing_token text;
