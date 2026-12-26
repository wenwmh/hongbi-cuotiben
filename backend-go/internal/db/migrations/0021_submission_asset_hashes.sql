CREATE TABLE IF NOT EXISTS submission_asset_hashes (
  batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  submission_id TEXT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  page_index INTEGER NOT NULL CHECK (page_index >= 1),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  asset_key TEXT NOT NULL CHECK (length(asset_key) > 0),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (submission_id, page_index)
);

CREATE INDEX IF NOT EXISTS idx_submission_asset_hashes_batch_sha256
  ON submission_asset_hashes (batch_id, sha256);
