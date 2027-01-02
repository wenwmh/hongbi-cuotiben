-- Preserves sqlcgen.Paper struct collapsing for internal/exports GetPaperByID
-- whose frozen query lists the 14 core 0017 papers columns explicitly.
ALTER TABLE papers
  DROP COLUMN extract_run_id,
  DROP COLUMN extract_token;
