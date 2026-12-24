ALTER TABLE providers DROP CONSTRAINT IF EXISTS providers_thinking_check;
ALTER TABLE providers ADD CONSTRAINT providers_thinking_check
  CHECK (thinking IN ('off','minimal','low','medium','high','xhigh','max'));
