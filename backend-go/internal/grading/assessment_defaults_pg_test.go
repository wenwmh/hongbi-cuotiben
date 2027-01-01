package grading_test

import (
	"encoding/json"
	"testing"
	"time"
)

// @regression HB-REG-REAL-E2E-20261229
func TestOfflineAssessmentDefaultsPG(t *testing.T) {
	env := newTestEnv(t)
	_, cookie := env.createUserSession("offline_assessment", "teacher")
	for _, payload := range []map[string]any{
		{"title": "随手批改"},
		{"title": "期中出门考"},
		{"title": "周五出门测"},
		{"title": "数学随堂测"},
		{"title": "模拟考"},
		{"title": "出门考", "assessmentSource": "homework"},
		{"title": "期末", "assessmentSource": "exam", "assessmentDate": "2026-12-01"},
	} {
		rec := env.doJSON("POST", "/api/batches", cookie, payload)
		var batch struct {
			CreatedAt                        time.Time
			AssessmentDate, AssessmentSource string
		}
		if rec.Code != 201 || json.Unmarshal(rec.Body.Bytes(), &batch) != nil {
			t.Fatalf("create: %d %s", rec.Code, rec.Body)
		}
		date, source := batch.CreatedAt.In(time.FixedZone("CST", 8*3600)).Format(time.DateOnly), "homework"
		switch payload["title"] {
		case "期中出门考", "周五出门测", "数学随堂测":
			source = "exit_ticket"
		case "模拟考":
			source = "exam"
		}
		if payload["assessmentDate"] != nil {
			date, source = "2026-12-01", "exam"
		}
		if batch.AssessmentDate != date || batch.AssessmentSource != source {
			t.Fatalf("got %+v, want %s %s", batch, date, source)
		}
	}
}
