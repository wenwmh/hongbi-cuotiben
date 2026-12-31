-- 0030: Upgrade legacy teacher/admin defaultRecheckMode from 'off' to 'smart'
-- while preserving student onboarding defaults and existing explicit custom prefs.

UPDATE users
SET prefs = jsonb_set(coalesce(prefs, '{}'::jsonb), '{defaultRecheckMode}', '"smart"'::jsonb, true)
WHERE role IN ('admin', 'teacher')
  AND coalesce(prefs->>'defaultRecheckMode', '') = 'off';
