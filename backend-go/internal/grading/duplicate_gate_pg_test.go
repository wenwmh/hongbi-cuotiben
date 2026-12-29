package grading_test

import (
	"encoding/base64"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// @regression HB-REG-REAL-E2E-20261229
func TestDuplicateRunRequiresExplicitConfirmation(t *testing.T) {
	env := newTestEnv(t)
	teacher, cookie := env.createUserSession("gate-teacher", "teacher")
	batch, first, second := seedDuplicatePageBatch(t, env, teacher)
	prefix := "/api/batches/" + batch
	createJSONSubmission(t, env, cookie, batch, first, "学生甲", [][]byte{sampleJPEGBytes}, uuid.NewString(), false)
	body := map[string]any{
		"label": "学生乙", "studentId": second, "requestId": uuid.NewString(),
		"files": []map[string]string{{"name": "scan.jpg", "mime": "image/jpeg", "data": base64.StdEncoding.EncodeToString(sampleJPEGBytes)}},
	}
	rr := env.doJSON(http.MethodPost, prefix+"/submissions", cookie, body)
	if rr.Code != http.StatusConflict || !strings.Contains(rr.Body.String(), "学生甲") || !strings.Contains(rr.Body.String(), "学生乙") {
		t.Fatalf("expected duplicate conflict, got %d %s", rr.Code, rr.Body)
	}
	var count int
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM submissions WHERE batch_id=$1`, batch).Scan(&count); err != nil || count != 1 {
		t.Fatalf("rejected upload persisted: count=%d err=%v", count, err)
	}
	rr = env.doJSON(http.MethodPost, prefix+"/submissions?allowDuplicates=true", cookie, body)
	if rr.Code != http.StatusCreated {
		t.Fatalf("confirmed upload %d %s", rr.Code, rr.Body)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE submissions SET status='failed' WHERE batch_id=$1`, batch); err != nil {
		t.Fatal(err)
	}
	rr = env.doJSON(http.MethodPost, prefix+"/run", cookie, nil)
	if rr.Code != http.StatusConflict || !strings.Contains(rr.Body.String(), "allowDuplicates") {
		t.Fatalf("unconfirmed retry %d %s", rr.Code, rr.Body)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM submissions WHERE batch_id=$1 AND status='failed'`, batch).Scan(&count); err != nil || count != 2 {
		t.Fatalf("partially queued duplicate batch: count=%d err=%v", count, err)
	}
	rr = env.doJSON(http.MethodPost, prefix+"/run", cookie, map[string]bool{"allowDuplicates": true})
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"queued":2`) {
		t.Fatalf("confirmed retry %d %s", rr.Code, rr.Body)
	}
}
