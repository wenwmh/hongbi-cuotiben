package exports_test

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave5_StudentExportPurePersonalMistakeWarningStripPG(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2027, 1, 2, 13, 0, 0, 0, time.UTC)

	f.seedUser("s_w5_self", "student_w5_self", "student", "Passw0rd!23")
	sCookie := f.loginAs("student_w5_self", "Passw0rd!23")

	f.mustExec(`
		INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at) VALUES
		('sm_self_clean', 's_w5_self', NULL, NULL, NULL, '[]'::jsonb, '干净自建题', '干净自建题干', '错解1', 'SELF_CLEAN_ANA_01', $1, $1),
		('sm_self_conf',  's_w5_self', NULL, NULL, NULL, '[]'::jsonb, '冲突自建题', '冲突自建题干', '错解2', 'SELF_SECRET_冲突待核', $1, $1),
		('sm_self_sand',  's_w5_self', NULL, NULL, NULL, '[]'::jsonb, '未验自建题', '未验自建题干', '错解3', 'SELF_SECRET_未经数值沙箱验证', $1, $1)
	`, now)

	for _, fmtName := range []string{"md", "html", "tex"} {
		rec := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
			"format": fmtName, "includeAnswers": true, "includeAnalysis": true,
			"mistakeIds": []string{"sm_self_clean", "sm_self_conf", "sm_self_sand"},
		}, sCookie)
		if rec.Code != http.StatusOK {
			t.Fatalf("student self export %s failed: %d %s", fmtName, rec.Code, rec.Body.String())
		}
		norm := strings.ReplaceAll(rec.Body.String(), `\_`, `_`)
		if !strings.Contains(norm, "SELF_CLEAN_ANA_01") {
			t.Fatalf("student self export %s stripped clean personal analysis:\n%s", fmtName, norm)
		}
		for _, forbidden := range []string{"SELF_SECRET_冲突待核", "冲突待核", "SELF_SECRET_未经数值沙箱验证", "未经数值沙箱验证"} {
			if strings.Contains(norm, forbidden) {
				t.Fatalf("student self export %s leaked warned personal analysis %q:\n%s", fmtName, forbidden, norm)
			}
		}
	}
}
