package classroom_test

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

// TestStage2_StudentMistakesPartScoresOverride_NullJSONB_And_SpatialCropProtectionPG16 verifies:
//  1. P1-3: GET /api/student/mistakes applies paper_items.part_scores_override to composite parts AND
//     handles legacy 'null'::jsonb scalars on parts/options_json/structured_options/answer_regions/corrections without PG 22023 HTTP 500.
//  2. P2-1: CountFigureKeyReferences includes spatial_regions.crop_image_key so pruning a student mistake
//     does NOT delete a figure crop still referenced by spatial_regions.
func TestStage2_StudentMistakesPartScoresOverride_NullJSONB_And_SpatialCropProtectionPG16(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()

	f.seedUser("t-s2", "tea_s2", "teacher", "Teacher1!2026", false)
	f.seedUser("stu-s2", "stu_s2", "student", "Student1!2026", false)
	cT := f.loginAs("tea_s2", "Teacher1!2026")
	cStu := f.loginAs("stu_s2", "Student1!2026")

	now := time.Now().UTC().Truncate(time.Millisecond)
	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "Stage2回归班"}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cStu, nil)

	spatialCropKey := "questions/q-s2-null/figures/live-spatial-crop.png"
	if err := f.store.Put(ctx, spatialCropKey, tinyPNG); err != nil {
		t.Fatalf("put spatialCropKey: %v", err)
	}

	// Q1: composite question (default parts 4+6=10, overridden on paper_items to 5+10=15)
	// Q2: legacy question with 'null'::jsonb scalars + crop referenced ONLY in spatial_regions.crop_image_key
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-s2', 't-s2', 'Stage2卷', '数学', '[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":50}]'::jsonb, 'done', 'library', $1, $1)`, now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, options_json, structured_options, answer_latex, analysis_latex, created_at, updated_at) VALUES
		('q-s2-ovr',  't-s2', 'verified', '数学', 'written', 10, '复合大题',
		  '[{"id":"p1","partNo":"(1)","maxScore":4,"stemLatex":"小问1","figureImageKey":"private/part","structuredOptions":[{"key":"A","figureKey":"private/nested","contentLatex":"子问选项"}]},{"id":"p2","partNo":"(2)","maxScore":6,"stemLatex":"小问2"}]'::jsonb,
		  '[]'::jsonb, '[{"key":"B","contentLatex":"主选项","figureImageKey":"private/option","figureKey":"private/legacy"}]'::jsonb, '答1', '解1', $1, $1),
		('q-s2-null', 't-s2', 'verified', '数学', 'written', 5, '历史空JSONB题',
		  'null'::jsonb, 'null'::jsonb, 'null'::jsonb, '答2', '解2', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, part_scores_override, created_at, updated_at) VALUES
		('pi-s2-ovr',  'p-s2', 'q-s2-ovr',  't-s2', 0, '1', 15, '{"p1":5,"p2":10}'::jsonb, $1, $1),
		('pi-s2-null', 'p-s2', 'q-s2-null', 't-s2', 1, '2', 5,  NULL, $1, $1)`, now)
	f.mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, width_px, height_px, full_image_key, preview_image_key, created_at)
		VALUES ('dp-s2', 'paper', 'p-s2', 'p-s2', 1, 800, 1000, 'p/full.jpg', 'p/prev.jpg', $1)`, now)
	f.mustExec(`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_image_key, created_at, updated_at)
		VALUES ('sr-s2', 'dp-s2', 'question_stem_figure', 'pi-s2-null', '', '[10,10,200,200]'::jsonb, $1, $2, $2)`, spatialCropKey, now)

	asgn := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "Stage2作业", "paperId": "p-s2", "showAnswers": true,
	}, cT, nil))
	f.doMultipart("/api/student/assignments/"+asgn.ID+"/submit", map[string]any{"note": "done"}, []multipartFileSpec{
		{Field: "files", Filename: "s.png", Mime: "image/png", Data: tinyPNG},
	}, cStu)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/grade", nil, cT, nil)

	var subID string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = 'stu-s2'`, asgn.ID).Scan(&subID)
	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 1, total_score = 0, max_score = 20 WHERE id = $1`, subID)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1`, asgn.ID)
	f.mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no, page, pages, answer_regions, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		('qr-s2-1', $1, 'pi-s2-ovr',  'q-s2-ovr',  'pi-s2-ovr',  0, '1', 1, '[1]'::jsonb, '[]'::jsonb,   'wrong', 0, 15, 'ok', 'x', now()),
		('qr-s2-2', $1, 'pi-s2-null', 'q-s2-null', 'pi-s2-null', 1, '2', 1, '[1]'::jsonb, 'null'::jsonb, 'wrong', 0, 5,  'ok', 'y', now())`, subID)

	if rec := f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/return", nil, cT, nil); rec.Code != http.StatusOK {
		t.Fatalf("return assignment: %d %s", rec.Code, rec.Body.String())
	}
	// Inject legacy 'null'::jsonb on mistakes.corrections and set mistake's snapshot figure_image_key = spatialCropKey
	f.mustExec(`UPDATE mistakes SET corrections = 'null'::jsonb, figure_image_key = $1 WHERE owner_id = 'stu-s2' AND question_result_id = 'qr-s2-2'`, spatialCropKey)

	// 1. P1-3: GET /api/student/mistakes?corrected=false MUST succeed (200, zero PG 22023) AND return overridden parts [5, 10]!
	recList := f.doJSON(http.MethodGet, "/api/student/mistakes?corrected=false", nil, cStu, nil)
	if recList.Code != http.StatusOK {
		t.Fatalf("GET /api/student/mistakes failed (PG 22023 regression?): %d %s", recList.Code, recList.Body.String())
	}
	var mistakeID string
	if err := f.pg.Pool.QueryRow(ctx, "SELECT id FROM mistakes WHERE question_result_id='qr-s2-1' AND owner_id='stu-s2'").Scan(&mistakeID); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/student/mistakes", "/api/student/mistakes/" + mistakeID} {
		rec := f.doJSON(http.MethodGet, path, nil, cStu, nil)
		data := rec.Body.String()
		if rec.Code != 200 || !strings.Contains(data, "主选项") || !strings.Contains(data, "子问选项") || strings.Contains(data, "figureImageKey") || strings.Contains(data, "figureKey") || strings.Contains(data, "private/") {
			t.Fatalf("unexpected student options at %s: %d %s", path, rec.Code, data)
		}
	}
	body := recList.Body.String()
	if !strings.Contains(body, `"maxScore":5`) || !strings.Contains(body, `"maxScore":10`) {
		t.Fatalf("student mistakes missing part_scores_override [5,10]: %s", body)
	}
	if strings.Contains(body, `"maxScore":4`) || strings.Contains(body, `"maxScore":6`) {
		t.Fatalf("student mistakes leaked un-overridden default parts [4,6]: %s", body)
	}

	// 2. P2-1: Mark qr-s2-2 correct and re-return assignment (triggers mistake prune & cleanupRetiredFigureKeys) ->
	//    spatialCropKey is still referenced by spatial_regions.crop_image_key so MUST NOT be deleted from storage!
	f.mustExec(`UPDATE question_results SET verdict = 'correct', score = 5 WHERE id = 'qr-s2-2'`)
	if rec := f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/return", nil, cT, nil); rec.Code != http.StatusOK {
		t.Fatalf("re-return assignment: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := f.store.Get(ctx, spatialCropKey, 1024*1024); err != nil {
		t.Fatalf("P2-1 regression: spatial_regions.crop_image_key %q was wrongly deleted on mistake prune: %v", spatialCropKey, err)
	}
}
