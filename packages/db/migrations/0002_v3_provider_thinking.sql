ALTER TABLE providers ADD COLUMN IF NOT EXISTS thinking text NOT NULL DEFAULT 'off';
ALTER TABLE providers DROP CONSTRAINT IF EXISTS providers_thinking_check;
ALTER TABLE providers ADD CONSTRAINT providers_thinking_check
  CHECK (thinking IN ('off','minimal','low','medium','high','xhigh'));
