package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type anomalySubViewResp struct {
	ID                      string           `json:"id"`
	StudentID               *string          `json:"studentId"`
	Label                   string           `json:"label"`
	NeedsReviewCount        int              `json:"needsReviewCount"`
	GradingAnomalies        []map[string]any `json:"gradingAnomalies"`
	GradingAnomaliesVersion string           `json:"gradingAnomaliesVersion"`
}

type anomalyBatchViewResp struct {
	Submissions []anomalySubViewResp `json:"submissions"`
	ReportGate  struct {
		CanGenerate bool `json:"canGenerate"`
		Blockers    []struct {
			SubmissionID            string `json:"submissionId"`
			ReviewState             string `json:"reviewState"`
			GradingAnomaliesVersion string `json:"gradingAnomaliesVersion"`
		} `json:"blockers"`
	} `json:"reportGate"`
}

// @regression HB-REG-ISSUE-218-ANOMALY-VER
func TestIssue218_AnomalyVersionStaleConfirm409_AB_ABA_ComboAndCompatPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, cookie := env.createUserSession("t_issue218_ver", "teacher")
	stuID, _ := env.createUserSession("s_issue218_ver", "student")

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, sql)
		}
	}

	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'218版本校验班','218888',now())`, clsID, teacherID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now())`, uuid.NewString(), clsID, stuID)

	paperID, qID, piID := seedWave3FormalPaper(t, env, teacherID, "1", 5)
	batchID := env.seedBatch(teacherID, "Issue218异常版本批次", &paperID)
	mustExec(`UPDATE batches SET class_id=$2 WHERE id=$1`, batchID, clsID)

	subID := env.seedSubmission(batchID, "原答卷名", "done", 1, nil)
	resID := env.seedResult(subID, "1", 0, ptrF(5), 5, "correct", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, resID, piID, qID)

	const anomA = `[{"kind":"unknown_question_no","questionNo":"99","detail":"越界题号 A"}]`
	const anomB = `[{"kind":"duplicate_question_no","questionNo":"1","detail":"重复题号 B"}]`

	getSub := func() anomalySubViewResp {
		t.Helper()
		rr := env.doJSON(http.MethodGet, "/api/submissions/"+subID, cookie, nil)
		if rr.Code != http.StatusOK {
			t.Fatalf("GET submission: %d %s", rr.Code, rr.Body.String())
		}
		var out anomalySubViewResp
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode submission: %v", err)
		}
		return out
	}

	getBatch := func() anomalyBatchViewResp {
		t.Helper()
		rr := env.doJSON(http.MethodGet, "/api/batches/"+batchID, cookie, nil)
		if rr.Code != http.StatusOK {
			t.Fatalf("GET batch: %d %s", rr.Code, rr.Body.String())
		}
		var out anomalyBatchViewResp
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode batch: %v", err)
		}
		return out
	}

	// 1. Persist Anomaly A (count=1) while normal questions are all settled.
	mustExec(`UPDATE submissions SET grading_anomalies=$2::jsonb, answer_sheet_warning='异常A', needs_review_count=1 WHERE id=$1`, subID, anomA)
	subA := getSub()
	batchA := getBatch()
	verA := subA.GradingAnomaliesVersion
	if verA == "" {
		t.Fatalf("expected non-empty gradingAnomaliesVersion for anomaly A")
	}
	if len(batchA.Submissions) != 1 || batchA.Submissions[0].GradingAnomaliesVersion != verA {
		t.Fatalf("GET /api/batches/{id} submissions version mismatch: got %+v want %q", batchA.Submissions, verA)
	}
	if batchA.ReportGate.CanGenerate || len(batchA.ReportGate.Blockers) != 1 ||
		batchA.ReportGate.Blockers[0].ReviewState != "anomaly_pending" ||
		batchA.ReportGate.Blockers[0].GradingAnomaliesVersion != verA {
		t.Fatalf("GET /api/batches/{id} reportGate blocker version mismatch: %+v want %q", batchA.ReportGate, verA)
	}

	// 2. Missing / empty / whitespace / mismatched-purpose version MUST be rejected (400) and leave anomalies untouched.
	badPayloads := []map[string]any{
		{"dismissAnomalies": true},
		{"dismissAnomalies": true, "expectedAnomaliesVersion": ""},
		{"dismissAnomalies": true, "expectedAnomaliesVersion": "   "},
		{"dismissAnomalies": true, "expectedAnomaliesVersion": nil},
		{"label": "误带版本", "expectedAnomaliesVersion": verA},
		{"dismissAnomalies": false, "expectedAnomaliesVersion": verA},
	}
	for i, payload := range badPayloads {
		rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, payload)
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("badPayload[%d] %v: expected 400, got %d %s", i, payload, rr.Code, rr.Body.String())
		}
	}

	// 3. Normal label & studentId PATCHes remain 100% compatible and MUST NOT rotate grading_anomalies_version.
	rrLabel := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, map[string]any{"label": "已改名答卷"})
	if rrLabel.Code != http.StatusOK {
		t.Fatalf("normal label PATCH: %d %s", rrLabel.Code, rrLabel.Body.String())
	}
	var labelView anomalySubViewResp
	if err := json.Unmarshal(rrLabel.Body.Bytes(), &labelView); err != nil {
		t.Fatal(err)
	}
	if labelView.Label != "已改名答卷" || labelView.GradingAnomaliesVersion != verA || len(labelView.GradingAnomalies) != 1 {
		t.Fatalf("normal label PATCH altered or dropped anomalies/version: %+v (want ver=%q)", labelView, verA)
	}

	rrClaim := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, map[string]any{"studentId": stuID})
	if rrClaim.Code != http.StatusOK {
		t.Fatalf("normal studentId claim PATCH: %d %s", rrClaim.Code, rrClaim.Body.String())
	}
	rrUnclaim := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, map[string]any{"studentId": nil})
	if rrUnclaim.Code != http.StatusOK {
		t.Fatalf("normal studentId unclaim PATCH: %d %s", rrUnclaim.Code, rrUnclaim.Body.String())
	}
	if afterMeta := getSub(); afterMeta.GradingAnomaliesVersion != verA {
		t.Fatalf("studentId/label PATCHes unexpectedly rotated version: got %q want %q", afterMeta.GradingAnomaliesVersion, verA)
	}

	// 4. Same-count A -> B replacement: stale confirmation using verA MUST return 409;
	//    combo PATCH (studentId + label + stale dismissAnomalies) MUST roll back atomically!
	mustExec(`UPDATE submissions SET grading_anomalies=$2::jsonb, answer_sheet_warning='异常B', needs_review_count=1 WHERE id=$1`, subID, anomB)
	subB := getSub()
	verB := subB.GradingAnomaliesVersion
	if verB == "" || verB == verA {
		t.Fatalf("expected rotated version for A->B, got verA=%q verB=%q", verA, verB)
	}

	rrStaleCombo := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, map[string]any{
		"studentId":                stuID,
		"label":                    "冲突不应生效的标签",
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": verA,
	})
	if rrStaleCombo.Code != http.StatusConflict {
		t.Fatalf("stale A->B combo confirm: expected 409, got %d %s", rrStaleCombo.Code, rrStaleCombo.Body.String())
	}

	// Verify ZERO partial writes: student_id still NULL, label unchanged, active anomalies still B, audit still NULL, count still 1, report & publish still 409!
	var dbStu *string
	var dbLabel, dbVer string
	var dbAnom, dbDismissed []byte
	var dbRevCnt int32
	if err := env.pool.QueryRow(ctx,
		`SELECT student_id, label, grading_anomalies, grading_anomalies_version, dismissed_grading_anomalies, needs_review_count FROM submissions WHERE id=$1`, subID,
	).Scan(&dbStu, &dbLabel, &dbAnom, &dbVer, &dbDismissed, &dbRevCnt); err != nil {
		t.Fatal(err)
	}
	if dbStu != nil || dbLabel != "已改名答卷" || dbVer != verB || dbRevCnt != 1 || len(dbDismissed) != 0 || !strings.Contains(string(dbAnom), "重复题号 B") {
		t.Fatalf("stale 409 leaked partial state: stu=%v label=%q ver=%q revCnt=%d dismissed=%q anom=%q",
			dbStu, dbLabel, dbVer, dbRevCnt, string(dbDismissed), string(dbAnom))
	}
	if rr := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/report", cookie, nil); rr.Code != http.StatusConflict {
		t.Fatalf("report must stay 409 after stale dismissal, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+batchID+"/publish", cookie, map[string]any{"published": true}); rr.Code != http.StatusConflict {
		t.Fatalf("publish must stay 409 after stale dismissal, got %d %s", rr.Code, rr.Body.String())
	}

	// 5. A -> B -> A (identical anomaly content regenerated!): MUST rotate to a brand-new verA2 != verA != verB,
	//    and stale verA MUST still return 409!
	mustExec(`UPDATE submissions SET grading_anomalies=$2::jsonb, answer_sheet_warning='异常A', needs_review_count=1 WHERE id=$1`, subID, anomA)
	subA2 := getSub()
	verA2 := subA2.GradingAnomaliesVersion
	if verA2 == "" || verA2 == verA || verA2 == verB {
		t.Fatalf("A->B->A MUST generate fresh version distinct from verA and verB: verA=%q verB=%q verA2=%q", verA, verB, verA2)
	}
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": verA,
	}); rr.Code != http.StatusConflict {
		t.Fatalf("A->B->A stale verA confirm MUST return 409, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/report", cookie, nil); rr.Code != http.StatusConflict {
		t.Fatalf("report must stay 409 after A->B->A stale verA confirm, got %d", rr.Code)
	}

	// 6. While submission is actively re-grading (status='grading'), dismissal with matching version MUST return 409!
	mustExec(`UPDATE submissions SET status='grading' WHERE id=$1`, subID)
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": verA2,
	}); rr.Code != http.StatusConflict {
		t.Fatalf("dismiss during grading status MUST return 409, got %d %s", rr.Code, rr.Body.String())
	}
	mustExec(`UPDATE submissions SET status='done' WHERE id=$1`, subID)

	// 7. Confirming with latest version verA2 succeeds (200), clears anomalies & version, archives version+actor+payload, unblocks report & publish!
	rrOK := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": verA2,
	})
	if rrOK.Code != http.StatusOK {
		t.Fatalf("fresh verA2 confirm: expected 200, got %d %s", rrOK.Code, rrOK.Body.String())
	}
	var okView anomalySubViewResp
	if err := json.Unmarshal(rrOK.Body.Bytes(), &okView); err != nil {
		t.Fatal(err)
	}
	if okView.NeedsReviewCount != 0 || len(okView.GradingAnomalies) != 0 || okView.GradingAnomaliesVersion != "" {
		t.Fatalf("expected cleared anomalies/version/count=0 in 200 response, got %+v", okView)
	}

	// 8. Duplicate click / second tab re-sending already-dismissed verA2 MUST return 409 and NOT append duplicate audit entries!
	if rrDup := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": verA2,
	}); rrDup.Code != http.StatusConflict {
		t.Fatalf("duplicate click after dismissal MUST return 409, got %d %s", rrDup.Code, rrDup.Body.String())
	}
	var archived []map[string]any
	var archivedRaw []byte
	var clearedVer *string
	if err := env.pool.QueryRow(ctx, `SELECT dismissed_grading_anomalies, grading_anomalies_version FROM submissions WHERE id=$1`, subID).Scan(&archivedRaw, &clearedVer); err != nil {
		t.Fatal(err)
	}
	if clearedVer != nil {
		t.Fatalf("expected grading_anomalies_version NULL after dismissal, got %q", *clearedVer)
	}
	if err := json.Unmarshal(archivedRaw, &archived); err != nil || len(archived) != 1 {
		t.Fatalf("expected exactly 1 audit entry, got %s (err=%v)", string(archivedRaw), err)
	}
	if archived[0]["version"] != verA2 || archived[0]["dismissedBy"] != teacherID {
		t.Fatalf("unexpected audit entry metadata: %+v", archived[0])
	}

	// 9. Report & publish gates now unblock cleanly!
	if rr := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/report", cookie, nil); rr.Code != http.StatusOK {
		t.Fatalf("report after valid dismissal: expected 200, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+batchID+"/publish", cookie, map[string]any{"published": true}); rr.Code != http.StatusOK {
		t.Fatalf("publish after valid dismissal: expected 200, got %d %s", rr.Code, rr.Body.String())
	}
}

// @regression HB-REG-ISSUE-218-ANOMALY-VER
func TestIssue218_Migration0036LegacyBackfillAndHTTPDismissPG(t *testing.T) {
	baseURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if baseURL == "" {
		if os.Getenv("REQUIRE_PG_TESTS") == "1" {
			t.Fatal("TEST_DATABASE_URL is required when REQUIRE_PG_TESTS=1")
		}
		t.Skip("TEST_DATABASE_URL is not set; skipping PG16 upgrade test")
	}

	ctx := context.Background()
	dbName := "hongbi_u0036_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	adminConn, err := pgx.Connect(ctx, baseURL)
	if err != nil {
		t.Fatalf("connect admin db: %v", err)
	}
	quoted := `"` + strings.ReplaceAll(dbName, `"`, `""`) + `"`
	if _, err := adminConn.Exec(ctx, "CREATE DATABASE "+quoted); err != nil {
		_ = adminConn.Close(ctx)
		t.Fatalf("create test db: %v", err)
	}
	_ = adminConn.Close(ctx)

	u, err := url.Parse(baseURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	u.Path = "/" + dbName
	pool, err := db.NewPool(ctx, db.PoolConfig{
		DatabaseURL:        u.String(),
		MaxConns:           4,
		MinConns:           1,
		StatementTimeoutMs: 15000,
		LockTimeoutMs:      5000,
		IdleInTxTimeoutMs:  10000,
	})
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	t.Cleanup(func() {
		pool.Close()
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if conn, cerr := pgx.Connect(dropCtx, baseURL); cerr == nil {
			_, _ = conn.Exec(dropCtx, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`, dbName)
			_, _ = conn.Exec(dropCtx, "DROP DATABASE IF EXISTS "+quoted)
			_ = conn.Close(dropCtx)
		}
	})

	// 1. Migrate only up to 0035, then seed legacy rows (1 with active anomalies + 1 normal NULL + 1 empty array).
	if _, err := db.RunMigrationsUpTo(ctx, pool, "0035_wave5_remediation"); err != nil {
		t.Fatalf("migrate up to 0035: %v", err)
	}

	env := newTestEnvWithPool(t, pool)
	teacherID, cookie := env.createUserSession("t_mig0036_http", "teacher")
	paperID, qID, piID := seedWave3FormalPaper(t, env, teacherID, "1", 5)
	batchID := env.seedBatch(teacherID, "0036存量升级批次", &paperID)
	subAnom := env.seedSubmission(batchID, "存量异常卷", "done", 1, nil)
	subNull := env.seedSubmission(batchID, "存量正常卷", "done", 1, nil)
	subEmpty := env.seedSubmission(batchID, "存量空异常卷", "done", 1, nil)
	for _, sid := range []string{subAnom, subNull, subEmpty} {
		rid := env.seedResult(sid, "1", 0, ptrF(5), 5, "correct", "ok")
		if _, err := pool.Exec(ctx, `UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rid, piID, qID); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `UPDATE submissions SET grading_anomalies='[{"kind":"unknown_question_no","questionNo":"99","detail":"存量越界"}]'::jsonb, answer_sheet_warning='存量越界', needs_review_count=1 WHERE id=$1`, subAnom); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE submissions SET grading_anomalies=NULL, needs_review_count=0 WHERE id=$1`, subNull); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE submissions SET grading_anomalies='[]'::jsonb, needs_review_count=0 WHERE id=$1`, subEmpty); err != nil {
		t.Fatal(err)
	}

	// 2. Apply migration 0036 on live legacy data.
	applied, err := db.RunMigrations(ctx, pool)
	if err != nil {
		t.Fatalf("apply 0036 migration: %v", err)
	}
	if len(applied) != 1 || applied[0] != "0036_grading_anomalies_version" {
		t.Fatalf("expected 0036_grading_anomalies_version applied, got %v", applied)
	}

	// 3. Verify lossless backfill on subAnom and NULL versions on subNull & subEmpty.
	var backfilledVer *string
	if err := pool.QueryRow(ctx, `SELECT grading_anomalies_version FROM submissions WHERE id=$1`, subAnom).Scan(&backfilledVer); err != nil {
		t.Fatal(err)
	}
	if backfilledVer == nil || *backfilledVer == "" {
		t.Fatalf("expected non-empty backfilled version for subAnom")
	}
	if _, err := uuid.Parse(*backfilledVer); err != nil {
		t.Fatalf("expected valid UUID backfilled version, got %q: %v", *backfilledVer, err)
	}
	for _, id := range []string{subNull, subEmpty} {
		var ver *string
		if err := pool.QueryRow(ctx, `SELECT grading_anomalies_version FROM submissions WHERE id=$1`, id).Scan(&ver); err != nil {
			t.Fatal(err)
		}
		if ver != nil {
			t.Fatalf("expected NULL version on normal legacy submission %s, got %q", id, *ver)
		}
	}

	// 4. Real HTTP verification: GET exposes backfilled version; wrong version -> 409; backfilled version -> 200 & unblocks report!
	rrGet := env.doJSON(http.MethodGet, "/api/submissions/"+subAnom, cookie, nil)
	if rrGet.Code != http.StatusOK {
		t.Fatalf("GET subAnom: %d %s", rrGet.Code, rrGet.Body.String())
	}
	var view anomalySubViewResp
	if err := json.Unmarshal(rrGet.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if view.GradingAnomaliesVersion != *backfilledVer || len(view.GradingAnomalies) != 1 {
		t.Fatalf("GET subAnom version mismatch: got %+v want %q", view, *backfilledVer)
	}

	if rrWrong := env.doJSON(http.MethodPatch, "/api/submissions/"+subAnom, cookie, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": uuid.NewString(),
	}); rrWrong.Code != http.StatusConflict {
		t.Fatalf("wrong version on 0036-backfilled row MUST return 409, got %d %s", rrWrong.Code, rrWrong.Body.String())
	}
	if rrBlocked := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/report", cookie, nil); rrBlocked.Code != http.StatusConflict {
		t.Fatalf("report must stay 409 before valid dismissal, got %d", rrBlocked.Code)
	}

	if rrOK := env.doJSON(http.MethodPatch, "/api/submissions/"+subAnom, cookie, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": *backfilledVer,
	}); rrOK.Code != http.StatusOK {
		t.Fatalf("valid dismissal with 0036-backfilled version expected 200, got %d %s", rrOK.Code, rrOK.Body.String())
	}
	if rrReport := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/report", cookie, nil); rrReport.Code != http.StatusOK {
		t.Fatalf("report after dismissing backfilled anomaly expected 200, got %d %s", rrReport.Code, rrReport.Body.String())
	}
}
