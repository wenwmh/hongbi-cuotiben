-- Preserves sqlcgen.Provider struct collapsing for internal/providers
-- whose frozen queries list the 13 core 0017 providers columns explicitly.
ALTER TABLE providers
  DROP COLUMN last_test_status,
  DROP COLUMN last_tested_at,
  DROP COLUMN vision_verified,
  DROP COLUMN vision_tested_at,
  DROP COLUMN tested_config_fingerprint;
