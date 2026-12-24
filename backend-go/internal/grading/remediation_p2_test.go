package grading_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
)

func TestRemediation_R2P1_SchemaLimitsAndRecheckCustomAndNonNullSlices(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	tID, tCookie := env.createUserSession("r2p1schema_t", "teacher")
	bID := env.seedBatch(tID, "SchemaBatch", nil)
	subID := env.seedSubmission(bID, "S1", "done", 1, nil)
	resID := env.seedResult(subID, "1", 0, ptrF(0), 10, "wrong", "ok")

	// 1. studentSteps 22,000 chars (6 x 3667) must succeed (<= 24000, each <= 4000),
	//    while > 24000 or single step > 4000 must return 400.
	validSteps := make([]string, 6)
	for i := range validSteps {
		validSteps[i] = strings.Repeat("a", 3667)
	}
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resID, tCookie, map[string]any{"studentSteps": validSteps}); rr.Code != http.StatusOK {
		t.Fatalf("expected 22k studentSteps to succeed, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resID, tCookie, map[string]any{"studentSteps": []string{strings.Repeat("b", 4001)}}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected single step >4000 to return 400, got %d", rr.Code)
	}
	tooBigSteps := make([]string, 7)
	for i := range tooBigSteps {
		tooBigSteps[i] = strings.Repeat("c", 3500)
	}
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resID, tCookie, map[string]any{"studentSteps": tooBigSteps}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected >24000 total studentSteps to return 400, got %d", rr.Code)
	}

	// 2. stepScores duplicate stepId and bad stepId must return 400.
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resID, tCookie, map[string]any{
		"stepScores": []map[string]any{
			{"stepId": "dup-1", "step": "A", "score": 2, "maxScore": 5, "note": ""},
			{"stepId": "dup-1", "step": "B", "score": 2, "maxScore": 5, "note": ""},
		},
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected duplicate stepId to return 400, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resID, tCookie, map[string]any{
		"stepScores": []map[string]any{{"stepId": "bad id!", "step": "A", "score": 2, "maxScore": 5, "note": ""}},
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected invalid stepId regex to return 400, got %d", rr.Code)
	}

	// 3. draftStandard over-length rubric step (>400) returns 400.
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID+"/draft-standard", tCookie, map[string]any{
		"questions": []map[string]any{{
			"no": "1", "kind": "written", "maxScore": 10, "stemLatex": "s",
			"rubric": []map[string]any{{"id": "r1", "step": strings.Repeat("x", 401), "points": 5, "rule": ""}},
		}},
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected rubric step >400 to return 400, got %d", rr.Code)
	}

	// 4. resolve-recheck: custom rejects verdict="review", rejects NUL in comment, applies errorTag,
	//    and preserves non-null [] for stepScores & issues in recheck JSONB.
	_, _ = env.pool.Exec(ctx,
		`UPDATE question_results SET recheck = '{"status":"pending","model":"m","agreed":false,"verdict":"partial","score":5,"maxScore":10,"comment":"alt","checkedAt":"2026-01-01T00:00:00.000Z"}'::jsonb WHERE id = $1`,
		resID,
	)
	if rr := env.doJSON(http.MethodPost, "/api/results/"+resID+"/resolve-recheck", tCookie, map[string]any{
		"choice": "custom", "score": 4, "verdict": "review",
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected custom verdict=review with score to return 400, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodPost, "/api/results/"+resID+"/resolve-recheck", tCookie, map[string]any{
		"choice": "custom", "score": 4, "comment": "bad\x00nul",
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected NUL comment in resolve-recheck to return 400, got %d", rr.Code)
	}
	rrOK := env.doJSON(http.MethodPost, "/api/results/"+resID+"/resolve-recheck", tCookie, map[string]any{
		"choice": "custom", "score": 4, "errorTag": "calculation", "comment": "fixed",
	})
	if rrOK.Code != http.StatusOK {
		t.Fatalf("resolve-recheck custom: %d %s", rrOK.Code, rrOK.Body.String())
	}
	var got struct {
		ErrorTag *string         `json:"errorTag"`
		Recheck  json.RawMessage `json:"recheck"`
	}
	_ = json.Unmarshal(rrOK.Body.Bytes(), &got)
	if got.ErrorTag == nil || *got.ErrorTag != "calculation" {
		t.Fatalf("expected errorTag=calculation applied in custom recheck, got %v", got.ErrorTag)
	}
	if !strings.Contains(string(got.Recheck), `"stepScores":[]`) || !strings.Contains(string(got.Recheck), `"issues":[]`) {
		t.Fatalf("expected non-null [] arrays on recheck JSONB, got %s", string(got.Recheck))
	}
}

func TestRemediation_R2P2_StrictUintRegionIndexAndSpatialCleanup(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	tID, tCookie := env.createUserSession("r2p2reg_t", "teacher")
	bID := env.seedBatch(tID, "RegionBatch", nil)
	subID := env.seedSubmission(bID, "S1", "done", 1, nil)
	r1 := env.seedResult(subID, "1", 0, ptrF(0), 5, "wrong", "ok")
	r2 := env.seedResult(subID, "2", 1, ptrF(0), 5, "wrong", "ok")

	// Strict ^\d+$ index parsing (R2 P2-1): -0 and +0 must return 400!
	for _, bad := range []string{"-0", "+0", "abc"} {
		if rr := env.doJSON(http.MethodDelete, "/api/results/"+r1+"/answer-regions/"+bad, tCookie, nil); rr.Code != http.StatusBadRequest {
			t.Fatalf("DELETE answer-regions/%s: want 400, got %d", bad, rr.Code)
		}
		if rr := env.doJSON(http.MethodGet, "/api/results/"+r1+"/slice?region="+bad, tCookie, nil); rr.Code != http.StatusBadRequest {
			t.Fatalf("GET slice?region=%s: want 400, got %d", bad, rr.Code)
		}
	}

	// Seed document_page + spatial_regions and part_results on r1 and r2, then test merge & split cleanup (R2 P2-3).
	docPageID := uuid.NewString()
	if _, err := env.pool.Exec(ctx,
		`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no, width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at)
		 VALUES ($1,'submission',$2,$2,1,0,1,800,1000,0,'k-full','k-prev',now())`,
		docPageID, subID,
	); err != nil {
		t.Fatalf("seed document_page: %v", err)
	}
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET part_results = '[{"partNo":"(1)","score":0,"maxScore":5,"verdict":"wrong"}]'::jsonb WHERE id = $1`, r1)
	for _, targetID := range []string{r1, r2} {
		_, err := env.pool.Exec(ctx,
			`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_mode, origin, verification_status, verification_note, created_at, updated_at)
			 VALUES ($1,$2,'answer_work',$3,'0','[10,10,100,100]'::jsonb,'answer_slice','ai','unverified','',now(),now())`,
			uuid.NewString(), docPageID, targetID,
		)
		if err != nil {
			t.Fatalf("seed spatial_region: %v", err)
		}
	}
	rrMerge := env.doJSON(http.MethodPost, "/api/submissions/"+subID+"/results/merge", tCookie, map[string]any{
		"resultIds": []string{r1, r2},
	})
	if rrMerge.Code != http.StatusOK {
		t.Fatalf("merge results: %d %s", rrMerge.Code, rrMerge.Body.String())
	}
	var srCount int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM spatial_regions WHERE target_id IN ($1, $2)`, r1, r2).Scan(&srCount)
	if srCount != 0 {
		t.Fatalf("expected merge to delete spatial_regions for first AND rest, remaining=%d", srCount)
	}
	var partResRaw []byte
	_ = env.pool.QueryRow(ctx, `SELECT part_results FROM question_results WHERE id = $1`, r1).Scan(&partResRaw)
	if string(partResRaw) != "[]" {
		t.Fatalf("expected merge to clear part_results to [], got %s", string(partResRaw))
	}

	// Now re-insert spatial_region on r1 and split it -> spatial_regions for r1 must be deleted!
	if _, err := env.pool.Exec(ctx,
		`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_mode, origin, verification_status, verification_note, created_at, updated_at)
		 VALUES ($1,$2,'answer_work',$3,'0','[10,10,100,100]'::jsonb,'answer_slice','ai','unverified','',now(),now())`,
		uuid.NewString(), docPageID, r1,
	); err != nil {
		t.Fatalf("re-seed spatial_region: %v", err)
	}
	rrSplit := env.doJSON(http.MethodPost, "/api/results/"+r1+"/split", tCookie, map[string]any{
		"parts": []map[string]any{
			{"questionNo": "1a", "maxScore": 5},
			{"questionNo": "1b", "maxScore": 5},
		},
	})
	if rrSplit.Code != http.StatusOK {
		t.Fatalf("split result: %d %s", rrSplit.Code, rrSplit.Body.String())
	}
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM spatial_regions WHERE target_id = $1`, r1).Scan(&srCount)
	if srCount != 0 {
		t.Fatalf("expected split to delete old spatial_regions on live.ID, remaining=%d", srCount)
	}
}

func TestRemediation_R2P2_StatsPriority_NullRejection_NulBytes_And_R1P2_SSE_StreamingExport(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	tID, tCookie := env.createUserSession("r2p2misc_t", "teacher")
	otherID, otherCookie := env.createUserSession("r2p2misc_other", "teacher")
	_ = otherID

	bID := env.seedBatch(tID, "MiscBatch", nil)
	s1 := env.seedSubmission(bID, "S1", "done", 1, nil)
	s2 := env.seedSubmission(bID, "S2", "done", 1, nil)
	r1 := env.seedResult(s1, "1", 0, ptrF(0), 5, "wrong", "ok")
	_ = env.seedResult(s2, "1", 0, ptrF(5), 5, "correct", "ok")

	// 1. Stats stem priority: firstWrongExcerpt beats draftStandard.stemLatex (R2 P2-4).
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET wrong_excerpt_latex = 'EXCERPT_STEM' WHERE id = $1`, r1)
	_ = env.doJSON(http.MethodPatch, "/api/batches/"+bID+"/draft-standard", tCookie, map[string]any{
		"questions": []map[string]any{{"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "DRAFT_STEM"}},
	})
	rrStats := env.doJSON(http.MethodGet, "/api/batches/"+bID+"/stats", tCookie, nil)
	if rrStats.Code != http.StatusOK {
		t.Fatalf("stats: %d %s", rrStats.Code, rrStats.Body.String())
	}
	var stats []struct {
		StemLatex string `json:"stemLatex"`
	}
	_ = json.Unmarshal(rrStats.Body.Bytes(), &stats)
	if len(stats) != 1 || stats[0].StemLatex != "EXCERPT_STEM" {
		t.Fatalf("expected firstWrongExcerpt to take priority over draftStandard, got %+v", stats)
	}

	// 2. Explicit null on non-nullable PATCH fields returns 400 (R2 P2-5).
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID, tCookie, map[string]any{"title": nil}); rr.Code != http.StatusBadRequest {
		t.Fatalf("PATCH batch title:null want 400, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID+"/publish", tCookie, map[string]any{"published": nil}); rr.Code != http.StatusBadRequest {
		t.Fatalf("PATCH publish published:null want 400, got %d", rr.Code)
	}

	// 3. NUL bytes and bad JSON upload name/mime return 400 (R2 P2-5).
	if rr := env.doJSON(http.MethodPost, "/api/submissions/"+s1+"/results", tCookie, map[string]any{
		"questionNo": "9", "studentAnswerLatex": "bad\x00nul",
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("createResult NUL want 400, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodPost, "/api/batches/"+bID+"/submissions", tCookie, map[string]any{
		"label": "BadMime",
		"files": []map[string]any{{"name": "x.bin", "mime": "text/html", "data": base64.StdEncoding.EncodeToString(samplePDFBytes)}},
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("JSON upload bad mime want 400, got %d", rr.Code)
	}

	// 4. POST /submissions/:id/run JSON files on done submission returns 409 (R1 P2-2).
	if rr := env.doJSON(http.MethodPost, "/api/submissions/"+s1+"/run", tCookie, map[string]any{
		"files": []map[string]any{{"name": "a.pdf", "mime": "application/pdf", "data": base64.StdEncoding.EncodeToString(samplePDFBytes)}},
	}); rr.Code != http.StatusConflict {
		t.Fatalf("JSON run with files on done submission want 409, got %d %s", rr.Code, rr.Body.String())
	}

	// 5. SSE pre-auth rejects unauthorized teacher with 403 immediately (R1 P2-4).
	if rr := env.doJSON(http.MethodGet, "/api/batches/"+bID+"/events", otherCookie, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("cross-teacher SSE want 403, got %d", rr.Code)
	}

	// 6. Streaming batch ZIP & merged PDF export (R1 P1-6).
	rrZip := env.doJSON(http.MethodGet, "/api/batches/"+bID+"/export/zip", tCookie, nil)
	if rrZip.Code != http.StatusOK {
		t.Fatalf("batch zip export: %d %s", rrZip.Code, rrZip.Body.String())
	}
	zr, err := zip.NewReader(bytes.NewReader(rrZip.Body.Bytes()), int64(rrZip.Body.Len()))
	if err != nil || len(zr.File) != 3 { // grades.csv + 2 PDFs
		t.Fatalf("expected valid zip with 3 entries, err=%v count=%d", err, len(zr.File))
	}
	rrPDF := env.doJSON(http.MethodGet, "/api/batches/"+bID+"/export/pdf", tCookie, nil)
	if rrPDF.Code != http.StatusOK || !bytes.HasPrefix(rrPDF.Body.Bytes(), []byte("%PDF-1.4")) {
		t.Fatalf("batch pdf export: %d %q", rrPDF.Code, rrPDF.Body.String())
	}
}

func TestRemediation_R2P1_DraftNullOptimisticLock_RegradeNullTemplate_PromoteAIUnbind(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	tID, tCookie := env.createUserSession("r2p1wire_t", "teacher")

	// 1. PATCH /draft-standard with explicit expectedUpdatedAt: null (R2 P1-3)
	bID := env.seedBatch(tID, "DraftNullBatch", nil)
	rr1 := env.doJSON(http.MethodPatch, "/api/batches/"+bID+"/draft-standard", tCookie, map[string]any{
		"expectedUpdatedAt": nil,
		"questions":         []map[string]any{{"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "s1"}},
	})
	if rr1.Code != http.StatusOK {
		t.Fatalf("expected 200 when draft is nil and expectedUpdatedAt=null, got %d %s", rr1.Code, rr1.Body.String())
	}
	rr2 := env.doJSON(http.MethodPatch, "/api/batches/"+bID+"/draft-standard", tCookie, map[string]any{
		"expectedUpdatedAt": nil,
		"questions":         []map[string]any{{"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "overwrite"}},
	})
	if rr2.Code != http.StatusConflict {
		t.Fatalf("expected 409 when draft exists and expectedUpdatedAt=null, got %d %s", rr2.Code, rr2.Body.String())
	}

	// 2. POST /results/:id/regrade with explicit promptTemplateId: null (R2 P1-5)
	subID := env.seedSubmission(bID, "S1", "done", 1, nil)
	resID := env.seedResult(subID, "1", 0, ptrF(0), 5, "wrong", "ok")
	rrRegr := env.doJSON(http.MethodPost, "/api/results/"+resID+"/regrade", tCookie, map[string]any{
		"promptTemplateId": nil,
		"instructions":     "reset template",
	})
	if rrRegr.Code != http.StatusAccepted {
		t.Fatalf("regrade with null template: %d %s", rrRegr.Code, rrRegr.Body.String())
	}
	var regrOptsRaw, jobArgsRaw []byte
	_ = env.pool.QueryRow(ctx, `SELECT regrade_options FROM question_results WHERE id = $1`, resID).Scan(&regrOptsRaw)
	_ = env.pool.QueryRow(ctx, `SELECT args FROM river_job WHERE kind = 'regrade_question' AND args->>'resultId' = $1 ORDER BY id DESC LIMIT 1`, resID).Scan(&jobArgsRaw)
	var optsMap, jobMap map[string]any
	_ = json.Unmarshal(regrOptsRaw, &optsMap)
	_ = json.Unmarshal(jobArgsRaw, &jobMap)
	if v, exists := optsMap["promptTemplateId"]; !exists || v != nil {
		t.Fatalf("expected explicit promptTemplateId:null in regrade_options, got %s", string(regrOptsRaw))
	}
	if v, exists := jobMap["promptTemplateId"]; !exists || v != nil {
		t.Fatalf("expected explicit promptTemplateId:null in river_job.args, got %s", string(jobArgsRaw))
	}

	// 3. BatchEvent progressText empty string NOT omitted (R2 P1-2)
	emptyStr := ""
	evRaw, _ := json.Marshal(grading.BatchEvent{Type: "submission", BatchID: bID, SubmissionID: subID, Status: "queued", ProgressText: &emptyStr})
	if !strings.Contains(string(evRaw), `"progressText":""`) {
		t.Fatalf("expected progressText:\"\" in BatchEvent JSON, got %s", string(evRaw))
	}
	resEvRaw, _ := json.Marshal(grading.BatchEvent{Type: "result", BatchID: bID, SubmissionID: subID, ResultID: resID, Status: "ok"})
	if strings.Contains(string(resEvRaw), `"progressText"`) {
		t.Fatalf("expected progressText omitted on result BatchEvent, got %s", string(resEvRaw))
	}

	// 4. promote-paper(extractWithAi=true) unbinds old autoDraft incomplete placeholder questions (R2 P1-4)
	draftPaperID, incQID := uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, full_latex, source_kind, created_at, updated_at) VALUES ($1,$2,'AutoDraft','','[]'::jsonb,'[]'::jsonb,0,'done','','','draft',now(),now())`, draftPaperID, tID)
	_, _ = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_mode, knowledge_points, rubric, content_fingerprint, usage_count, normalized_text, embedding_space, created_at, updated_at) VALUES ($1,$2,'incomplete','','written',5,'placeholder','[]'::jsonb,'[]'::jsonb,'auto','[]'::jsonb,'','','none','none','auto','[]'::jsonb,'[]'::jsonb,'fp_inc',1,'placeholder','',now(),now())`, incQID, tID)
	_, _ = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES ($1,$2,$3,$4,0,'1',5,now(),now())`, incQID, draftPaperID, incQID, tID)
	_, _ = env.pool.Exec(ctx, `INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, max_score, stem_latex, options_json, structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_mode, knowledge_points, rubric, normalized_text, embedding_space, created_at, updated_at) VALUES ($1,$2,$3,$4,0,'1','written',5,'placeholder','[]'::jsonb,'[]'::jsonb,'auto','[]'::jsonb,'','','none','none','auto','[]'::jsonb,'[]'::jsonb,'placeholder','',now(),now())`, incQID, draftPaperID, tID, incQID)

	bAI := env.seedBatch(tID, "AutoDraftPromoteAI", &draftPaperID)
	sAI := env.seedSubmission(bAI, "StuAI", "done", 1, nil)
	rAI := env.seedResult(sAI, "1", 0, ptrF(0), 5, "wrong", "ok")
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET question_id=$1, paper_question_id=$1, paper_item_id=$1 WHERE id=$2`, incQID, rAI)

	rrProm := env.doJSON(http.MethodPost, "/api/batches/"+bAI+"/promote-paper", tCookie, map[string]any{"extractWithAi": true})
	if rrProm.Code != http.StatusCreated {
		t.Fatalf("promote extractWithAi with autoDraft: %d %s", rrProm.Code, rrProm.Body.String())
	}
	var boundQID *string
	_ = env.pool.QueryRow(ctx, `SELECT question_id FROM question_results WHERE id = $1`, rAI).Scan(&boundQID)
	if boundQID != nil {
		t.Fatalf("expected incomplete question_id unbound on question_results, got %v", *boundQID)
	}
	var incCount int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM questions WHERE id = $1`, incQID).Scan(&incCount)
	if incCount != 0 {
		t.Fatalf("expected orphaned incomplete question deleted, count=%d", incCount)
	}
}
