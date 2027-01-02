-- Preserves sqlcgen.PaperItem struct collapsing for packages whose frozen queries/*.sql
-- list the 11 core 0017 paper_items columns explicitly (before Wave 2 migrates them).
ALTER TABLE paper_items
  DROP COLUMN source_page;
