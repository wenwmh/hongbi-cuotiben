package classroom_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// @invariant HB-INV-CLASSROOM-IMPORT
func TestClassroomFullLifecycle_BatchImport_Multipart_Dedupe_RiverAndUDS(t *testing.T) {
	f := newClassroomFixture(t, true) // Exercise PY_TOOLS_UDS Unix Domain Socket for PDF annotate + merge!
	ctx := context.Background()

	f.seedUser("admin-1", "admin_u", "admin", "AdminPass!2026", false)
	f.seedUser("teacher-1", "teacher_u", "teacher", "TeacherPass!2026", false)
	f.seedUser("stu-join", "stu_joiner", "student", "StudentPass!2026", false)

	cT1 := f.loginAs("teacher_u", "TeacherPass!2026")
	cJoin := f.loginAs("stu_joiner", "StudentPass!2026")

	// 1. Classes CRUD + three batches of work for the 8-worker scrypt pool.
	const studentCount = 24
	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "高三火箭班"}, cT1, nil))
	if len(cls.Code) != 6 {
		t.Fatalf("expected 6-digit class code, got %q", cls.Code)
	}
	if list := decodeRec[[]classroom.ClassView](t, f.doJSON(http.MethodGet, "/api/classes", nil, cT1, nil)); len(list) != 1 {
		t.Fatalf("expected 1 class, got %d", len(list))
	}

	batchStudents := make([]map[string]any, studentCount)
	for i := range batchStudents {
		entry := map[string]any{"username": fmt.Sprintf("bulk_stu_%03d", i+1)}
		if i == 0 {
			entry["password"] = "BulkStu001!Pass"
		}
		batchStudents[i] = entry
	}
	impRec := f.doJSON(http.MethodPost, "/api/classes/"+cls.ID+"/students", map[string]any{"students": batchStudents}, cT1, nil)
	if impRec.Code != http.StatusOK {
		t.Fatalf("batch import failed: %d %s", impRec.Code, impRec.Body.String())
	}
	if strings.Contains(impRec.Body.String(), "passwordHash") || strings.Contains(impRec.Body.String(), "password_hash") {
		t.Fatalf("student response leaked password hash: %s", impRec.Body.String())
	}
	imported := decodeRec[[]classroom.UserView](t, impRec)
	if len(imported) != studentCount {
		t.Fatalf("expected %d imported students, got %d", studentCount, len(imported))
	}
	// Verify scrypt hash created outside TX works for real login, and GET + DELETE /classes/:id/students work.
	cBulk1 := f.loginAs("bulk_stu_001", "BulkStu001!Pass")
	_ = cBulk1
	if stuList := decodeRec[[]classroom.UserView](t, f.doJSON(http.MethodGet, "/api/classes/"+cls.ID+"/students", nil, cT1, nil)); len(stuList) != studentCount {
		t.Fatalf("expected %d students in class, got %d", studentCount, len(stuList))
	}
	for i := 1; i < studentCount; i++ {
		if r := f.doJSON(http.MethodDelete, "/api/classes/"+cls.ID+"/students/"+imported[i].ID, nil, cT1, nil); r.Code != http.StatusNoContent {
			t.Fatalf("remove student %d: %d", i, r.Code)
		}
	}

	// 2. Student 6-digit join + idempotency + brute-force 429 rate limiter
	j1 := decodeRec[classroom.JoinClassResponse](t, f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cJoin, nil))
	if !j1.Joined || j1.AlreadyMember {
		t.Fatalf("expected first join Joined=true, got %+v", j1)
	}
	j2 := decodeRec[classroom.JoinClassResponse](t, f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cJoin, nil))
	if j2.Joined || !j2.AlreadyMember {
		t.Fatalf("expected second join AlreadyMember=true, got %+v", j2)
	}
	if myCls := decodeRec[[]classroom.StudentClassView](t, f.doJSON(http.MethodGet, "/api/student/classes", nil, cJoin, nil)); len(myCls) != 1 || myCls[0].TeacherUsername != "teacher_u" {
		t.Fatalf("unexpected student classes: %+v", myCls)
	}
	if r := f.doJSON(http.MethodDelete, "/api/student/classes/nonexistent-cls", nil, cJoin, nil); r.Code != http.StatusNotFound {
		t.Fatalf("leave unjoined class expected 404, got %d", r.Code)
	}
	got429 := false
	for attempt := 0; attempt < 12; attempt++ {
		r := f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": "000000"}, cJoin, nil)
		if r.Code == http.StatusTooManyRequests {
			if !strings.Contains(r.Body.String(), "加入班级尝试过于频繁，请稍后重试") || r.Header().Get("Retry-After") == "" {
				t.Fatalf("unexpected 429 response: %s headers=%v", r.Body.String(), r.Header())
			}
			got429 = true
			break
		}
	}
	if !got429 {
		t.Fatal("expected 429 rate limit on repeated class code brute-force attempts")
	}

	// 3. Seed shared external embedding provider (so return enqueues index_vectors with MistakeIDs!) + pool question
	now := time.Now().UTC()
	figKey := "figures/pool-dedup.png"
	_ = f.store.Put(ctx, figKey, tinyPNG)
	f.mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, embedding_model, encrypted_key, shared, created_at)
		VALUES ('prov-ext', 'admin-1', 'SharedEmb', 'openai-completions', 'https://api.openai.com/v1', 'gpt-4o', 'text-embedding-3-small', 'enc', true, $1)`, now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, figure_image_key, figure_mode, created_at, updated_at)
		VALUES ('q-dedup', 'teacher-1', 'verified', '数学', 'written', 5, '立体几何外接球体积计算', '36\pi', '球半径 R=3', $2, 'image', $1, $1)`, now, figKey)
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-dedup', 'teacher-1', '立体几何卷', '数学', '[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":50}]'::jsonb, 'done', 'library', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pq-dedup', 'p-dedup', 'q-dedup', 'teacher-1', 0, '1', 5, $1, $1)`, now)

	// 4. Create Assignment 1 (multipart) + Attachment GET/HEAD/304 + Student multipart submit & resubmit orphan cleanup
	asgn1 := decodeRec[classroom.AssignmentDetailView](t, f.doMultipart("/api/assignments", map[string]any{
		"classId": cls.ID, "title": "周测一", "paperId": "p-dedup", "showAnswers": true, "allowResubmit": true,
	}, []multipartFileSpec{{Field: "attachments", Filename: "handout.pdf", Mime: "application/pdf", Data: tinyPDF}}, cT1))

	for _, c := range []*http.Cookie{cT1, cJoin} {
		gRec := f.doJSON(http.MethodGet, "/api/assignments/"+asgn1.ID+"/attachments/0", nil, c, nil)
		if gRec.Code != http.StatusOK || gRec.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("GET attachment failed: %d", gRec.Code)
		}
		etag := gRec.Header().Get("ETag")
		hRec := f.doJSON(http.MethodHead, "/api/assignments/"+asgn1.ID+"/attachments/0", nil, c, nil)
		if hRec.Code != http.StatusOK || hRec.Body.Len() != 0 {
			t.Fatalf("HEAD attachment failed: %d len=%d", hRec.Code, hRec.Body.Len())
		}
		nmRec := f.doJSON(http.MethodGet, "/api/assignments/"+asgn1.ID+"/attachments/0", nil, c, map[string]string{"If-None-Match": etag})
		if nmRec.Code != http.StatusNotModified {
			t.Fatalf("expected 304 on ETag match, got %d", nmRec.Code)
		}
	}

	// Rev 1 submit -> replaced by Rev 2 multi-file submit (PDF + PNG); verify rev-1 unreferenced key deleted from storage!
	sub1 := decodeRec[classroom.StudentSubmitResponse](t, f.doMultipart("/api/student/assignments/"+asgn1.ID+"/submit", map[string]any{"note": "初稿"}, []multipartFileSpec{
		{Field: "files", Filename: "draft.png", Mime: "image/png", Data: tinyPNG},
	}, cJoin))
	if sub1.Revision != 1 {
		t.Fatalf("expected rev 1, got %d", sub1.Revision)
	}
	var rev1FilesRaw []byte
	_ = f.pg.Pool.QueryRow(ctx, `SELECT files FROM assignment_submissions WHERE id = $1`, sub1.ID).Scan(&rev1FilesRaw)
	var rev1Assets []classroom.SourceAsset
	_ = json.Unmarshal(rev1FilesRaw, &rev1Assets)

	sub2Rec := f.doMultipart("/api/student/assignments/"+asgn1.ID+"/submit", map[string]any{"note": "终稿"}, []multipartFileSpec{
		{Field: "files", Filename: "page1.pdf", Mime: "application/pdf", Data: tinyPDF},
		{Field: "files", Filename: "page2.jpg", Mime: "image/jpeg", Data: tinyJPG},
	}, cJoin)
	if sub2Rec.Code != http.StatusOK {
		t.Fatalf("resubmit failed: %d %s", sub2Rec.Code, sub2Rec.Body.String())
	}
	if _, gErr := f.store.Get(ctx, rev1Assets[0].Key, 1024*1024); gErr == nil {
		t.Fatalf("expected unreferenced rev-1 file %s to be deleted after resubmit", rev1Assets[0].Key)
	}
	// GET + HEAD submitted file
	if r := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn1.ID+"/files/0", nil, cJoin, nil); r.Code != http.StatusOK {
		t.Fatalf("GET submitted file 0: %d", r.Code)
	}
	if r := f.doJSON(http.MethodHead, "/api/student/assignments/"+asgn1.ID+"/files/1", nil, cJoin, nil); r.Code != http.StatusOK || r.Body.Len() != 0 {
		t.Fatalf("HEAD submitted file 1: %d", r.Code)
	}

	// 5. Grade -> verify River InsertTx "grade_submission" + DELETE 409 lock guard while grading!
	grRes := decodeRec[classroom.GradeAssignmentResult](t, f.doJSON(http.MethodPost, "/api/assignments/"+asgn1.ID+"/grade", map[string]any{"studentIds": []string{"stu-join"}}, cT1, nil))
	if len(grRes.QueuedIDs) != 1 || grRes.QueuedIDs[0] != "stu-join" {
		t.Fatalf("unexpected grade result: %+v", grRes)
	}
	var riverGradeCnt int
	_ = f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind = 'grade_submission'`).Scan(&riverGradeCnt)
	if riverGradeCnt != 1 {
		t.Fatalf("expected 1 river_job grade_submission atomically inserted, got %d", riverGradeCnt)
	}
	if del409 := f.doJSON(http.MethodDelete, "/api/assignments/"+asgn1.ID, nil, cT1, nil); del409.Code != http.StatusConflict {
		t.Fatalf("expected 409 deleting assignment with in-flight grading submission, got %d", del409.Code)
	}

	// Simulate grading finished with needs_review -> return skips; resolve needs_review -> return succeeds + enqueues index_vectors!
	var subID1 string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = 'stu-join'`, asgn1.ID).Scan(&subID1)
	set := "render-" + subID1
	full := assets.PageKey("submission", set, 1, "full")
	legacyTeacher := "pages/submission/" + set + "/2-preview.jpg"
	legacyStudent := "pages/submission/" + set + "/p-2-full.jpg"
	pageObjects := map[string][]byte{
		full: tinyJPG, legacyTeacher: []byte("legacy teacher"), legacyStudent: []byte("legacy student"),
		"custom/old.jpg": []byte("old"), "custom/current.jpg": []byte("current"),
	}
	for key, data := range pageObjects {
		if err := f.store.Put(ctx, key, data); err != nil {
			t.Fatal(err)
		}
	}
	f.mustExec(`UPDATE submissions SET rendered_page_set_id = $2 WHERE id = $1`, subID1, set)
	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 2, total_score = 1, max_score = 5, needs_review_count = 1 WHERE id = $1`, subID1)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1 AND student_id = 'stu-join'`, asgn1.ID)
	f.mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, width_px, height_px, full_image_key, preview_image_key, created_at)
		VALUES ('dp-1', 'submission', $1, $2, 1, 800, 1000, 'custom/missing.jpg', 'custom/current.jpg', now()),
		       ('dp-old', 'submission', $1, $1, 1, 800, 1000, 'custom/old.jpg', 'custom/old.jpg', now())`, subID1, set)
	f.mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no, page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ('qr-j1', $1, 'pq-dedup', 'q-dedup', 'pq-dedup', 0, '1', 1, '[1]'::jsonb, 200, 'wrong', 0, 5, 'needs_review', '12\pi', '公式系数错', now())`, subID1)

	skipRet := decodeRec[classroom.ReturnAssignmentResult](t, f.doJSON(http.MethodPost, "/api/assignments/"+asgn1.ID+"/return", nil, cT1, nil))
	if len(skipRet.ReturnedIDs) != 0 || len(skipRet.Skipped) != 1 || !strings.Contains(skipRet.Skipped[0].Reason, "存疑") {
		t.Fatalf("expected needs_review skip, got %+v", skipRet)
	}
	f.mustExec(`UPDATE submissions SET needs_review_count = 0 WHERE id = $1`, subID1)
	f.mustExec(`UPDATE question_results SET status = 'ok' WHERE id = 'qr-j1'`)

	okRet := decodeRec[classroom.ReturnAssignmentResult](t, f.doJSON(http.MethodPost, "/api/assignments/"+asgn1.ID+"/return", map[string]any{"teacherNote": "订正外接球"}, cT1, nil))
	if len(okRet.ReturnedIDs) != 1 {
		t.Fatalf("expected return ok, got %+v", okRet)
	}
	var riverIdxArgs []byte
	if err := f.pg.Pool.QueryRow(ctx, `SELECT args FROM river_job WHERE kind = 'index_vectors' ORDER BY id DESC LIMIT 1`).Scan(&riverIdxArgs); err != nil {
		t.Fatalf("expected river_job index_vectors on return: %v", err)
	}
	var parsedIdx classroom.IndexVectorsJobArgs
	if err := json.Unmarshal(riverIdxArgs, &parsedIdx); err != nil || len(parsedIdx.MistakeIDs) != 1 || parsedIdx.OwnerID != "stu-join" {
		t.Fatalf("expected index_vectors args to carry mistakeIds & ownerId, got %s (err=%v)", string(riverIdxArgs), err)
	}

	// Verify student figure GET/HEAD, pages GET/HEAD, UDS multi-file export.pdf (annotate x2 + merge x1!), and mistake PATCH
	for _, ep := range []string{
		"/api/student/assignments/" + asgn1.ID + "/results/qr-j1/figure",
		"/api/student/assignments/" + asgn1.ID + "/pages/1?resolution=full",
	} {
		if r := f.doJSON(http.MethodGet, ep, nil, cJoin, nil); r.Code != http.StatusOK {
			t.Fatalf("GET %s: %d %s", ep, r.Code, r.Body.String())
		}
		if r := f.doJSON(http.MethodHead, ep, nil, cJoin, nil); r.Code != http.StatusOK || r.Body.Len() != 0 {
			t.Fatalf("HEAD %s: %d", ep, r.Code)
		}
	}
	for query, key := range map[string]string{
		"1?resolution=full": full, "1": "custom/current.jpg",
		"2?resolution=full": legacyStudent, "2": legacyTeacher,
	} {
		r := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn1.ID+"/pages/"+query, nil, cJoin, nil)
		if r.Code != http.StatusOK || !bytes.Equal(r.Body.Bytes(), pageObjects[key]) {
			t.Fatalf("student page %s: %d, want %s", query, r.Code, key)
		}
	}
	if pdfR := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn1.ID+"/export.pdf?mode=detailed", nil, cJoin, nil); pdfR.Code != http.StatusOK || !strings.Contains(pdfR.Body.String(), "merged-mock") {
		t.Fatalf("UDS multi-file export.pdf failed: %d %s", pdfR.Code, pdfR.Body.String())
	}

	// Mark mistake mastered=true & favorite=true, then fail same question on Assignment 2 -> deduplicated into 1 mistake with attemptCount=2, mastered reset to false!
	ms1 := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes?q=外接球", nil, cJoin, nil))
	if len(ms1) != 1 || ms1[0].MatchMeta == nil {
		t.Fatalf("keyword search student mistakes failed: %+v", ms1)
	}
	mID := ms1[0].ID
	f.doJSON(http.MethodPatch, "/api/student/mistakes/"+mID, map[string]any{"favorite": true, "mastered": true}, cJoin, nil)

	// Assignment 2 on same paper/question -> return -> cross-exam dedupe merge!
	asgn2 := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "周测二复测", "paperId": "p-dedup", "showAnswers": true,
	}, cT1, nil))
	f.doJSON(http.MethodPost, "/api/student/assignments/"+asgn2.ID+"/submit", map[string]any{
		"files": []map[string]any{{"name": "p1.png", "mime": "image/png", "data": base64.StdEncoding.EncodeToString(tinyPNG)}},
	}, cJoin, nil)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn2.ID+"/grade", nil, cT1, nil)
	var subID2 string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = 'stu-join'`, asgn2.ID).Scan(&subID2)
	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 1, total_score = 0, max_score = 5 WHERE id = $1`, subID2)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1 AND student_id = 'stu-join'`, asgn2.ID)
	f.mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES ('qr-j2', $1, 'pq-dedup', 'q-dedup', 'pq-dedup', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 5, 'ok', '24\pi', now())`, subID2)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn2.ID+"/return", nil, cT1, nil)

	ms2 := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes?questionResultId=qr-j1", nil, cJoin, nil))
	if len(ms2) != 1 || ms2[0].ID != mID || ms2[0].AttemptCount != 2 || !ms2[0].Favorite || ms2[0].Mastered {
		t.Fatalf("expected cross-exam deduplicated mistake (attemptCount=2, favorite=true, mastered=false), got %+v", ms2)
	}

	// Teacher class-student mistake figure GET/HEAD (student-only cropped figure fallback) + student correction WebP GET/HEAD
	stuCropKey := "figures/stu-crop.png"
	_ = f.store.Put(ctx, stuCropKey, tinyPNG)
	f.mustExec(`UPDATE questions SET figure_image_key = NULL WHERE id = 'q-dedup'`)
	f.mustExec(`UPDATE mistakes SET figure_image_key = $1 WHERE id = $2`, stuCropKey, mID)
	for _, meth := range []string{http.MethodGet, http.MethodHead} {
		if r := f.doJSON(meth, "/api/classes/"+cls.ID+"/students/stu-join/mistakes/qr-j2/figure", nil, cT1, nil); r.Code != http.StatusOK {
			t.Fatalf("%s teacher class student mistake figure: %d %s", meth, r.Code, r.Body.String())
		}
	}
	f.doJSON(http.MethodPost, "/api/student/mistakes/"+mID+"/corrections", map[string]any{
		"image": map[string]any{"mime": "image/webp", "data": base64.StdEncoding.EncodeToString(tinyWebP)},
	}, cJoin, nil)
	for _, meth := range []string{http.MethodGet, http.MethodHead} {
		if r := f.doJSON(meth, "/api/student/mistakes/"+mID+"/corrections/0/image", nil, cJoin, nil); r.Code != http.StatusOK {
			t.Fatalf("%s student correction image: %d", meth, r.Code)
		}
	}

	// 6. GET /api/assignments summary pushdown + DELETE /api/assignments/:id cascade & orphan file cleanup
	asgnList := decodeRec[[]classroom.AssignmentSummaryView](t, f.doJSON(http.MethodGet, "/api/assignments?classId="+cls.ID, nil, cT1, nil))
	if len(asgnList) != 2 {
		t.Fatalf("expected 2 assignments in summary list, got %d", len(asgnList))
	}
	attKey := asgn1.Attachments[0].Key
	if delRec := f.doJSON(http.MethodDelete, "/api/assignments/"+asgn1.ID, nil, cT1, nil); delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE assignment 1 failed: %d %s", delRec.Code, delRec.Body.String())
	}
	for key := range pageObjects {
		if _, err := f.store.Get(ctx, key, 1024); !errors.Is(err, storage.ErrNotFound) {
			t.Errorf("assignment page %q left behind: %v", key, err)
		}
	}
	if _, gErr := f.store.Get(ctx, attKey, 1024*1024); gErr == nil {
		t.Fatalf("expected deleted assignment attachment %s to be cleaned from storage", attKey)
	}

	// 7. 50 MiB streaming PDF multipart submission succeeds (201), while >50 MiB PDF rejects with 413!
	asgn50 := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "50MiB流式大文件测试",
	}, cT1, nil))
	pdf50MiB := make([]byte, 50*1024*1024)
	copy(pdf50MiB, tinyPDF)
	copy(pdf50MiB[len(pdf50MiB)-7:], "%%EOF\n")
	sub50Rec := f.doMultipart("/api/student/assignments/"+asgn50.ID+"/submit", map[string]any{"note": "50MB整卷"}, []multipartFileSpec{
		{Field: "files", Filename: "scan50.pdf", Mime: "application/pdf", Data: pdf50MiB},
	}, cJoin)
	if sub50Rec.Code != http.StatusCreated {
		t.Fatalf("50 MiB PDF multipart submit failed: %d %s", sub50Rec.Code, sub50Rec.Body.String())
	}
	pdf51MiB := make([]byte, 50*1024*1024+4096)
	copy(pdf51MiB, tinyPDF)
	sub51Rec := f.doMultipart("/api/student/assignments/"+asgn50.ID+"/submit", map[string]any{"note": "超限"}, []multipartFileSpec{
		{Field: "files", Filename: "over50.pdf", Mime: "application/pdf", Data: pdf51MiB},
	}, cJoin)
	if sub51Rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for >50 MiB PDF, got %d %s", sub51Rec.Code, sub51Rec.Body.String())
	}
}
