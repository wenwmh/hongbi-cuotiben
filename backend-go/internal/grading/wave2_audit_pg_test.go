package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestWave2_AnomalyAuditTrail_PromoteSettledClamp_ExportGates_MultiModule_OfflineMistakesPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, cookie := env.createUserSession("t_wave2_grading", "teacher")
	stuAID, _ := env.createUserSession("s_wave2_a", "student")
	stuBID, _ := env.createUserSession("s_wave2_b", "student")

	// --- Part 1 (0422-P0-3): dismissAnomalies archives audit snapshot into submissions.dismissed_grading_anomalies ---
	bAnom := env.seedBatch(teacherID, "消警审计留痕批次", nil)
	subAnom := env.seedSubmission(bAnom, "异常卷", "done", 1, nil)
	_ = env.seedResult(subAnom, "1", 0, ptrF(5), 5, "correct", "ok")
	_, err := env.pool.Exec(ctx, `UPDATE submissions SET grading_anomalies = '[{"kind":"unknown_question_no","questionNo":"88","detail":"越界题号 88"}]'::jsonb, needs_review_count = 1 WHERE id = $1`, subAnom)
	if err != nil {
		t.Fatal(err)
	}
	var anomVer string
	if err := env.pool.QueryRow(ctx, `SELECT grading_anomalies_version FROM submissions WHERE id = $1`, subAnom).Scan(&anomVer); err != nil || anomVer == "" {
		t.Fatalf("expected grading_anomalies_version minted on anomaly write: %q (err=%v)", anomVer, err)
	}
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subAnom, cookie, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": anomVer,
	}); rr.Code != http.StatusOK {
		t.Fatalf("dismissAnomalies: %d %s", rr.Code, rr.Body.String())
	}
	var archivedRaw []byte
	if err := env.pool.QueryRow(ctx, `SELECT dismissed_grading_anomalies FROM submissions WHERE id = $1`, subAnom).Scan(&archivedRaw); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(archivedRaw), teacherID) || !strings.Contains(string(archivedRaw), "越界题号 88") {
		t.Fatalf("0422-P0-3: expected dismissed_grading_anomalies audit trail, got %s", string(archivedRaw))
	}

	// --- Part 2 (0422-P1-3): promoteFastTx caps candidate & suppresses AI analysis even when gate.CanGenerate==true or FromDraft==false ---
	bProm := env.seedBatch(teacherID, "全核清固化不洗白批次", nil)
	subProm := env.seedSubmission(bProm, "已核清卷", "done", 1, nil)
	resProm := env.seedResult(subProm, "1", 0, ptrF(0), 5, "wrong", "ok")
	misProm := uuid.NewString()
	_, err = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at)
		VALUES ($1,$2,$3,'第1题','解方程 x=1','x=0','',now(),now())`, misProm, teacherID, resProm)
	if err != nil {
		t.Fatal(err)
	}
	dsReady := `{"status":"ready","updatedAt":"2027-01-01T00:00:00.000Z","questions":[{"no":"1","kind":"written","maxScore":5,"stemLatex":"解方程 x=1","answerLatex":"1","analysisLatex":"UNREVIEWED_AI_DRAFT_ANALYSIS_999","rubric":[]}]}`
	_, _ = env.pool.Exec(ctx, `UPDATE batches SET draft_standard = $2::jsonb WHERE id = $1`, bProm, dsReady)

	rrProm := env.doJSON(http.MethodPost, "/api/batches/"+bProm+"/promote-paper", cookie, map[string]any{
		"fromDraft": true, "title": "已核清草稿固化卷", "subject": "数学",
	})
	if rrProm.Code != http.StatusCreated {
		t.Fatalf("promote-paper FromDraft=true: %d %s", rrProm.Code, rrProm.Body.String())
	}
	var poolSt, mAnal string
	_ = env.pool.QueryRow(ctx, `SELECT q.pool_status FROM questions q JOIN paper_items pi ON pi.question_id=q.id JOIN batches b ON b.paper_id=pi.paper_id WHERE b.id=$1`, bProm).Scan(&poolSt)
	_ = env.pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, misProm).Scan(&mAnal)
	if poolSt != "candidate" || mAnal != "" {
		t.Fatalf("0422-P1-3: settled promoteFastTx leaked pool_status=%q or backfilled AI analysis=%q", poolSt, mAnal)
	}

	bPromSeed := env.seedBatch(teacherID, "单卷提取固化测试", nil)
	subSeed := env.seedSubmission(bPromSeed, "单卷源", "done", 1, nil)
	_ = env.seedResult(subSeed, "1", 0, ptrF(2), 5, "partial", "ok")
	rrSeed := env.doJSON(http.MethodPost, "/api/batches/"+bPromSeed+"/promote-paper", cookie, map[string]any{
		"submissionId": subSeed, "fromDraft": false, "title": "单卷固化", "subject": "数学",
	})
	if rrSeed.Code != http.StatusCreated {
		t.Fatalf("promote-paper FromDraft=false: %d %s", rrSeed.Code, rrSeed.Body.String())
	}
	var seedPoolSt string
	_ = env.pool.QueryRow(ctx, `SELECT q.pool_status FROM questions q JOIN paper_items pi ON pi.question_id=q.id JOIN batches b ON b.paper_id=pi.paper_id WHERE b.id=$1`, bPromSeed).Scan(&seedPoolSt)
	if seedPoolSt != "incomplete" && seedPoolSt != "candidate" {
		t.Fatalf("0422-P1-3: FromDraft=false leaked pool_status=%q into verified pool", seedPoolSt)
	}

	// --- Part 3 (0823-P1-2): CSV & Annotated PDF output "待核" / "?" on scored needs_review & review_hold items ---
	bExp := env.seedBatch(teacherID, "导出终态门禁批次", nil)
	srcKey := "originals/submission/exp-p1.pdf"
	_ = env.store.Put(ctx, srcKey, samplePDFBytes)
	subExp := env.seedSubmission(bExp, "张导出", "done", 1, nil)
	_, _ = env.pool.Exec(ctx, `UPDATE submissions SET source_files = $2::jsonb WHERE id = $1`,
		subExp, `[{"key":"`+srcKey+`","name":"p1.pdf","mime":"application/pdf","size":48}]`)
	_ = env.seedResult(subExp, "1", 0, ptrF(5), 5, "correct", "ok")
	resUnsettled := env.seedResult(subExp, "2", 1, ptrF(4), 5, "partial", "needs_review")
	resHeld := env.seedResult(subExp, "3", 2, ptrF(0), 5, "wrong", "ok")
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET error_tag='计算错误' WHERE id IN ($1,$2)`, resUnsettled, resHeld)
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET review_hold = '{"reason":"待核对原卷","heldAt":"2027-01-01T00:00:00Z"}'::jsonb WHERE id = $1`, resHeld)

	rrCSV := env.doJSON(http.MethodGet, "/api/batches/"+bExp+"/export/csv", cookie, nil)
	if rrCSV.Code != http.StatusOK {
		t.Fatalf("grades.csv: %d %s", rrCSV.Code, rrCSV.Body.String())
	}
	csvBody := rrCSV.Body.String()
	if !strings.Contains(csvBody, `"5","待核","待核"`) || strings.Contains(csvBody, "计算错误") {
		t.Fatalf("0823-P1-2: CSV leaked unsettled numeric score or error tag: %s", csvBody)
	}
	rrPDF := env.doJSON(http.MethodGet, "/api/submissions/"+subExp+"/export.pdf", cookie, nil)
	if rrPDF.Code != http.StatusOK {
		t.Fatalf("export.pdf: %d %s", rrPDF.Code, rrPDF.Body.String())
	}
	env.pyState.mu.Lock()
	annJSON := env.pyState.lastAnnotations
	env.pyState.mu.Unlock()
	if !strings.Contains(annJSON, `? 2：待核/5`) || !strings.Contains(annJSON, `? 3：待核/5`) {
		t.Fatalf("0823-P1-2: Annotated PDF stamped check/cross on unsettled results: %s", annJSON)
	}

	// --- Part 4 (0823-P0-2): Multi-module duplicate question_no across canRegradeTx, calibrate, & batch report ---
	paperMod := uuid.NewString()
	qM1, qM2 := uuid.NewString(), uuid.NewString()
	piM1, piM2 := "slot-mod1-"+uuid.NewString()[:8], "slot-mod2-"+uuid.NewString()[:8]
	if _, err := env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'多模块重号卷','数学','[{"key":"m.pdf","name":"m.pdf","mime":"application/pdf","size":10}]'::jsonb,'[]'::jsonb,1,'done','library',now(),now())`, paperMod, teacherID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, content_fingerprint, created_at, updated_at)
		VALUES ($1,$3,'verified','数学','fill',3,'模块一第1题','10','fp-m1',now(),now()),
		       ($2,$3,'verified','数学','fill',5,'模块二第1题','20','fp-m2',now(),now())`, qM1, qM2, teacherID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$3,$4,$6,0,'1.',3,now(),now()), ($2,$3,$5,$6,1,'1.',5,now(),now())`, piM1, piM2, paperMod, qM1, qM2, teacherID); err != nil {
		t.Fatal(err)
	}

	bMod := env.seedBatch(teacherID, "多模块校准与报告批次", &paperMod)
	subMod := env.seedSubmission(bMod, "陈多模1", "done", 1, nil)
	rM1 := env.seedResult(subMod, "1.", 0, ptrF(3), 3, "correct", "ok")
	if _, err := env.pool.Exec(ctx, `UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rM1, piM1, qM1); err != nil {
		t.Fatal(err)
	}
	rM2 := env.seedResult(subMod, "1.", 1, ptrF(2), 5, "partial", "ok")
	if _, err := env.pool.Exec(ctx, `UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3, teacher_overridden=true WHERE id=$1`, rM2, piM2, qM2); err != nil {
		t.Fatal(err)
	}
	subMod2 := env.seedSubmission(bMod, "陈多模2", "done", 1, nil)
	rM1b := env.seedResult(subMod2, "1.", 0, ptrF(3), 3, "correct", "ok")
	if _, err := env.pool.Exec(ctx, `UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rM1b, piM1, qM1); err != nil {
		t.Fatal(err)
	}
	rM2b := env.seedResult(subMod2, "1.", 1, ptrF(0), 5, "wrong", "ok")
	if _, err := env.pool.Exec(ctx, `UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rM2b, piM2, qM2); err != nil {
		t.Fatal(err)
	}

	rrRep := env.doJSON(http.MethodGet, "/api/batches/"+bMod+"/report", cookie, nil)
	if rrRep.Code != http.StatusOK {
		t.Fatalf("0823-P0-2: multi-module batch report failed: %d %s", rrRep.Code, rrRep.Body.String())
	}
	var repOut struct {
		Questions []struct {
			QuestionNo string `json:"questionNo"`
		} `json:"questions"`
	}
	_ = json.Unmarshal(rrRep.Body.Bytes(), &repOut)
	if len(repOut.Questions) != 2 {
		t.Fatalf("0823-P0-2: expected 2 separate module rows in batch report, got %+v", repOut.Questions)
	}

	// Targeted calibration on Module 2 slot MUST queue ONLY subMod2's rM2b (leaving Module 1 rM1b untouched in status='ok')!
	rrCal := env.doJSON(http.MethodPost, "/api/batches/"+bMod+"/calibrate-question", cookie, map[string]any{
		"questionNo":       "1.",
		"paperQuestionId":  piM2,
		"exampleResultIds": []string{rM2},
		"instructions":     "按新标准给分",
	})
	if rrCal.Code != http.StatusAccepted && rrCal.Code != http.StatusOK {
		t.Fatalf("0823-P0-2: slot-scoped calibrate failed: %d %s", rrCal.Code, rrCal.Body.String())
	}
	var stM1, stM2 string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id=$1`, rM1b).Scan(&stM1)
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id=$1`, rM2b).Scan(&stM2)
	if stM1 != "ok" || stM2 != "regrading" {
		t.Fatalf("0823-P0-2: expected Module 1 ok & Module 2 regrading, got m1=%q m2=%q", stM1, stM2)
	}
	// Module 1 "1." regrade via HTTP canRegradeTx MUST also succeed (never 409 "关联试卷题目已变更"!).
	rrRegM1 := env.doJSON(http.MethodPost, "/api/results/"+rM1b+"/regrade", cookie, map[string]any{})
	if rrRegM1.Code != http.StatusAccepted && rrRegM1.Code != http.StatusOK {
		t.Fatalf("0823-P0-2: Module 1 regrade blocked by last-wins canRegradeTx: %d %s", rrRegM1.Code, rrRegM1.Body.String())
	}

	// --- Part 5 (0823-P1-3): Offline class batch claim -> publish -> reassign -> unassign student mistakes lifecycle ---
	clsID := uuid.NewString()
	_, err = env.pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'初三离线班','881122',now())`, clsID, teacherID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now()), ($4,$2,$5,now())`, uuid.NewString(), clsID, stuAID, uuid.NewString(), stuBID)
	if err != nil {
		t.Fatal(err)
	}
	bOff := env.seedBatch(teacherID, "周五离线周测", &paperMod)
	_, _ = env.pool.Exec(ctx, `UPDATE batches SET class_id = $2 WHERE id = $1`, bOff, clsID)
	subOff := env.seedSubmission(bOff, "匿名卷01", "done", 1, &stuAID)
	rOff1 := env.seedResult(subOff, "1.", 0, ptrF(0), 3, "wrong", "ok")
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rOff1, piM1, qM1)
	rOff2 := env.seedResult(subOff, "1.", 1, ptrF(5), 5, "correct", "ok")
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rOff2, piM2, qM2)

	// Publish offline batch -> stuA gets 1 mistake!
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bOff+"/publish", cookie, map[string]any{"published": true}); rr.Code != http.StatusOK {
		t.Fatalf("publish offline batch: %d %s", rr.Code, rr.Body.String())
	}
	countMistakes := func(uid string) int {
		var n int
		_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1`, uid).Scan(&n)
		return n
	}
	if countMistakes(stuAID) != 1 || countMistakes(stuBID) != 0 {
		t.Fatalf("0823-P1-3: expected stuA=1 stuB=0 mistakes on offline publish, got stuA=%d stuB=%d", countMistakes(stuAID), countMistakes(stuBID))
	}

	// Reassign submission stuA -> stuB on published offline batch -> stuA mistake rolled back to 0, stuB gets 1!
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subOff, cookie, map[string]any{"studentId": stuBID}); rr.Code != http.StatusOK {
		t.Fatalf("reassign student stuA->stuB: %d %s", rr.Code, rr.Body.String())
	}
	if countMistakes(stuAID) != 0 || countMistakes(stuBID) != 1 {
		t.Fatalf("0823-P1-3: expected stuA=0 stuB=1 mistakes after reassign, got stuA=%d stuB=%d", countMistakes(stuAID), countMistakes(stuBID))
	}

	// Unassign submission stuB -> null -> stuB mistake rolled back to 0!
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subOff, cookie, map[string]any{"studentId": nil}); rr.Code != http.StatusOK {
		t.Fatalf("unassign student: %d %s", rr.Code, rr.Body.String())
	}
	if countMistakes(stuBID) != 0 {
		t.Fatalf("0823-P1-3: expected stuB=0 mistakes after unassign, got %d", countMistakes(stuBID))
	}
}
