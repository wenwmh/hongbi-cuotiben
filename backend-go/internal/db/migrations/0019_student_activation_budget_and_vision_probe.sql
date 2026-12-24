-- Migration 0019: Student activation tokens (#118), shared AI daily/global quotas (#107),
-- assignment dueAt/late submission flags (#109), and AI provider vision probe state (#119).
-- Strictly idempotent (CREATE TABLE/INDEX IF NOT EXISTS, ADD COLUMN IF NOT EXISTS).

-- 1. Issue #107: Persistent multi-instance student/global AI usage quota ledger
CREATE TABLE IF NOT EXISTS ai_usage_quotas (
  scope_key text NOT NULL,
  window_date date NOT NULL,
  request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  total_tokens bigint NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  estimated_cost_usd double precision NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, window_date)
);

CREATE INDEX IF NOT EXISTS ai_usage_quotas_window_date_idx
  ON ai_usage_quotas (window_date);

-- 2. Issue #109: Unified server-clock dueAt & late submission flags
ALTER TABLE assignments
  ADD COLUMN IF NOT EXISTS allow_late boolean NOT NULL DEFAULT true;

ALTER TABLE assignment_submissions
  ADD COLUMN IF NOT EXISTS is_late boolean NOT NULL DEFAULT false;

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS is_late boolean NOT NULL DEFAULT false;

-- 3. Issue #118: Single-use SHA-256 hashed student activation tokens (never plaintext)
CREATE TABLE IF NOT EXISTS student_activation_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  class_id text REFERENCES classes(id) ON DELETE SET NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS student_activation_tokens_token_hash_uidx
  ON student_activation_tokens (token_hash);

CREATE INDEX IF NOT EXISTS student_activation_tokens_user_active_idx
  ON student_activation_tokens (user_id, created_at DESC)
  WHERE used_at IS NULL;

-- 4. Issue #119: Provider text/vision probe status & config fingerprint staleness
ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS last_test_status text;

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS last_tested_at timestamptz;

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS vision_verified boolean NOT NULL DEFAULT false;

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS vision_tested_at timestamptz;

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS tested_config_fingerprint text;
