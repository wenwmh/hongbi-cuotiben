package grading_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func (e *testEnv) execPageFixture(sql string, args ...any) {
	e.t.Helper()
	if _, err := e.pool.Exec(context.Background(), sql, args...); err != nil {
		e.t.Fatal(err)
	}
}

func TestSubmissionPagesCropPromoteDelete(t *testing.T) {
	ctx := context.Background()
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("teacher_pages", "teacher")
	batch := e.seedBatch(owner, "四页卷", nil)
	sub := e.seedSubmission(batch, "学生甲", "done", 0, nil)
	result := e.seedResult(sub, "1", 0, ptrF(2), 5, "partial", "ok")
	set := "render-" + sub
	e.execPageFixture(`UPDATE submissions SET rendered_page_set_id=$2,page_count=4 WHERE id=$1`, sub, set)
	e.execPageFixture(`INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,width_px,height_px,full_image_key,preview_image_key)
		VALUES ('old','submission',$1,$1,1,800,1000,'custom/old.jpg','custom/old.jpg'),
		       ('stale','submission',$1,$2,2,800,1000,'custom/missing.jpg','custom/missing.jpg'),
		       ('four','submission',$1,$2,4,800,1000,'custom/four.jpg','custom/thumb.jpg'),
		       ('unrelated','submission','other',$2,1,800,1000,'custom/other.jpg','custom/other.jpg')`, sub, set)
	want := []string{
		assets.PageKey("submission", set, 1, "full"),
		"pages/submission/" + set + "/2-full.jpg",
		"pages/submission/" + set + "/p-3-preview.jpg",
		"custom/four.jpg",
	}
	keys := append([]string{"custom/old.jpg", "custom/thumb.jpg", assets.PageKey("submission", set, 4, "full"),
		assets.PageKey("submission", set, 1, "preview")}, want...)
	for _, k := range append(keys, "custom/other.jpg") {
		if err := e.store.Put(ctx, k, []byte(k)); err != nil {
			t.Fatal(err)
		}
	}

	for i, key := range want {
		page := i + 1
		rr := e.doJSON(http.MethodGet, fmt.Sprintf("/api/submissions/%s/pages/%d?resolution=full", sub, page), cookie, nil)
		if rr.Code != 200 || rr.Body.String() != key {
			t.Fatalf("page %d: %d %s", page, rr.Code, rr.Body.String())
		}
		if page == 1 {
			rr = e.doJSON(http.MethodGet, "/api/results/"+result+"/slice?region=0", cookie, nil)
		} else {
			rr = e.doJSON(http.MethodPost, "/api/results/"+result+"/recrop-slice", cookie, map[string]any{
				"page": page, "bbox": []int{20, 80, 400, 500}, "expectedRenderedPageSetId": set,
			})
		}
		e.pyState.mu.Lock()
		got := e.pyState.lastCropSource
		e.pyState.mu.Unlock()
		if rr.Code != 200 || got != key {
			t.Fatalf("page %d crop from %q, want %q: %d %s", page, got, key, rr.Code, rr.Body.String())
		}
	}
	rr := e.doJSON(http.MethodPatch, "/api/batches/"+batch+"/draft-standard", cookie, map[string]any{
		"questions": []map[string]any{{"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "1+1", "answerLatex": "2", "rubric": []any{}}},
	})
	if rr.Code != 200 {
		t.Fatalf("draft: %d %s", rr.Code, rr.Body.String())
	}
	promote := "/api/batches/" + batch + "/promote-paper"
	req := map[string]any{"fromDraft": true, "submissionId": sub, "title": "正式卷"}
	if err := e.store.Delete(ctx, want[2]); err != nil {
		t.Fatal(err)
	}
	if rr := e.doJSON(http.MethodPost, promote, cookie, req); rr.Code != http.StatusConflict {
		t.Fatalf("missing page: %d %s", rr.Code, rr.Body.String())
	}
	if err := e.store.Put(ctx, want[2], []byte(want[2])); err != nil {
		t.Fatal(err)
	}
	rr = e.doJSON(http.MethodPost, promote, cookie, req)
	var out struct{ Paper struct{ ID string } }
	if rr.Code != 201 || json.Unmarshal(rr.Body.Bytes(), &out) != nil || out.Paper.ID == "" {
		t.Fatalf("promote: %d %s", rr.Code, rr.Body.String())
	}
	if rr := e.doJSON(http.MethodDelete, "/api/submissions/"+sub, cookie, nil); rr.Code != 204 {
		t.Fatalf("delete: %d %s", rr.Code, rr.Body.String())
	}
	for _, k := range keys {
		if _, err := e.store.Get(ctx, k, 1024); !errors.Is(err, storage.ErrNotFound) {
			t.Errorf("page %s not cleaned: %v", k, err)
		}
	}
	if _, err := e.store.Get(ctx, "custom/other.jpg", 1024); err != nil {
		t.Fatalf("unrelated page deleted: %v", err)
	}
	for i, src := range want {
		res := "full"
		if i == 2 {
			res = "preview"
		}
		dst := assets.PageKey("paper", out.Paper.ID, i+1, res)
		if data, err := e.store.Get(ctx, dst, 1024); err != nil || string(data) != src {
			t.Errorf("promoted %s: %s %v", dst, data, err)
		}
	}
}

func TestSubmissionMistakeOnlyForResolvedLossOnExactResult(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("teacher_mistake", "teacher")
	a, _ := e.createUserSession("student_a", "student")
	b, _ := e.createUserSession("student_b", "student")
	batch := e.seedBatch(owner, "同题跨生", nil)
	first := e.seedSubmission(batch, "甲", "done", 1, &a)
	second := e.seedSubmission(batch, "乙", "done", 1, &b)
	e.execPageFixture(`INSERT INTO questions(id,owner_id,stem_latex,created_at,updated_at) VALUES('q',$1,'题干',now(),now())`, owner)
	other := e.seedResult(first, "1", 0, ptrF(0), 5, "wrong", "ok")
	addMistake := func(id string) {
		e.execPageFixture(`INSERT INTO mistakes(id,owner_id,question_result_id,question_id,title,stem_latex,student_wrong_latex,analysis_latex,created_at,updated_at)
			VALUES($1,$2,$3,'q','错题','题干','作答','解析',now(),now())`, "m-"+id, owner, id)
	}
	addMistake(other)
	var expected string
	for i, test := range []struct {
		verdict, status string
		score           *float64
		linked          bool
	}{
		{"correct", "ok", ptrF(5), false},
		{"wrong", "ok", ptrF(0), false},
		{"review", "needs_review", nil, true},
		{"wrong", "needs_review", ptrF(0), true},
		{"correct", "ok", ptrF(5), true},
		{"partial", "ok", ptrF(2), true},
	} {
		id := e.seedResult(second, strconv.Itoa(i+1), i, test.score, 5, test.verdict, test.status)
		if test.linked {
			addMistake(id)
		}
		if test.verdict == "partial" {
			expected = id
		}
	}
	missing := e.seedResult(second, "7", 6, ptrF(0), 5, "blank", "ok")
	addMistake(missing)
	e.execPageFixture(`UPDATE question_results SET recheck_reason='incomplete_pages' WHERE id=$1`, missing)
	e.execPageFixture(`UPDATE question_results SET question_id='q' WHERE submission_id IN ($1,$2)`, first, second)
	rr := e.doJSON(http.MethodGet, "/api/submissions/"+second, cookie, nil)
	var detail struct {
		Results []struct {
			ID        string
			MistakeID *string
		}
	}
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &detail) != nil || len(detail.Results) != 7 {
		t.Fatalf("get submission: %d %s", rr.Code, rr.Body.String())
	}
	for _, r := range detail.Results {
		if r.ID == expected {
			if r.MistakeID == nil || *r.MistakeID != "m-"+expected {
				t.Error("missing own resolved mistake")
			}
		} else if r.MistakeID != nil {
			t.Errorf("unexpected mistake %s on %s", *r.MistakeID, r.ID)
		}
	}
}

func TestSubmissionPaperOverrideAuditSurvivesCommentEdit(t *testing.T) {
	ctx := context.Background()
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("teacher_override", "teacher")
	batch := e.seedBatch(owner, "纸卷核对", nil)
	sub := e.seedSubmission(batch, "学生", "done", 2, nil)
	result := e.seedResult(sub, "1", 0, ptrF(2), 5, "partial", "needs_review")
	var version time.Time
	if err := e.pool.QueryRow(ctx, `SELECT updated_at FROM question_results WHERE id=$1`, result).Scan(&version); err != nil {
		t.Fatal(err)
	}
	path := "/api/results/" + result
	req := map[string]any{"reviewSource": "paper_override", "reviewPage": 2, "score": 3, "expectedUpdatedAt": version}
	if rr := e.doJSON(http.MethodPatch, path, cookie, req); rr.Code != 400 {
		t.Fatalf("wrong target page: %d %s", rr.Code, rr.Body.String())
	}
	req["reviewPage"] = 1
	e.execPageFixture(`UPDATE question_results SET review_evidence='{"reason":"missing_page"}' WHERE id=$1`, result)
	if rr := e.doJSON(http.MethodPatch, path, cookie, req); rr.Code != 409 {
		t.Fatalf("missing page: %d %s", rr.Code, rr.Body.String())
	}
	e.execPageFixture(`UPDATE question_results SET review_evidence=NULL WHERE id=$1`, result)
	if rr := e.doJSON(http.MethodPatch, path, cookie, req); rr.Code != 200 {
		t.Fatalf("paper override: %d %s", rr.Code, rr.Body.String())
	}
	var comment string
	if err := e.pool.QueryRow(ctx, `SELECT comment FROM question_results WHERE id=$1`, result).Scan(&comment); err != nil || comment != "不错" {
		t.Fatalf("original comment: %q, %v", comment, err)
	}
	if rr := e.doJSON(http.MethodPatch, path, cookie, map[string]any{"comment": "过程完整"}); rr.Code != 200 {
		t.Fatalf("comment edit: %d %s", rr.Code, rr.Body.String())
	}
	var count int
	err := e.pool.QueryRow(ctx, `SELECT count(*) FROM result_review_events
		WHERE result_id=$1 AND actor_id=$2 AND action='paper_override:1' AND score=3`, result, owner).Scan(&count)
	if err != nil || count != 1 {
		t.Fatalf("paper audit count: %d %v", count, err)
	}
}

func TestWorkerAndBatchSubmissionPageCleanup(t *testing.T) {
	ctx := context.Background()
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("teacher_worker_pages", "teacher")
	batch := e.seedBatch(owner, "重渲染", nil)
	sub := e.seedSubmission(batch, "学生", "done", 1, nil)
	deps := grader.WorkerDeps{Pool: e.pool, Store: e.store}
	old := "old-render"
	oldKeys := []string{"custom/old.jpg", "pages/submission/old-render/1-full.jpg", "pages/submission/old-render/p-1-preview.jpg"}
	current := assets.PageKey("submission", sub, 1, "full")
	e.execPageFixture(`INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,width_px,height_px,full_image_key,preview_image_key)
		VALUES ('old','submission',$1,$2,1,800,1000,$3,'custom/missing.jpg'),
		       ('current','submission',$1,$1,1,800,1000,$4,'custom/batch.jpg')`, sub, old, oldKeys[0], current)
	for _, k := range append(oldKeys, "custom/batch.jpg") {
		if err := e.store.Put(ctx, k, []byte(k)); err != nil {
			t.Fatal(err)
		}
	}
	for res, want := range map[string]string{"full": oldKeys[0], "preview": oldKeys[2]} {
		key, data, err := deps.ReadSubmissionPageBytes(ctx, sub, &old, 1, res)
		if err != nil || key != want || string(data) != key {
			t.Fatalf("worker source: %q, %q, %v", key, data, err)
		}
	}
	deps.RemoveSubmissionPages(ctx, sub, &old, 1)
	for _, k := range oldKeys {
		if _, err := e.store.Get(ctx, k, 1024); !errors.Is(err, storage.ErrNotFound) {
			t.Errorf("old key %q left after rerender: %v", k, err)
		}
	}
	if _, err := e.store.Get(ctx, current, 1024); err != nil {
		t.Fatal("active page removed", err)
	}
	if rr := e.doJSON(http.MethodDelete, "/api/batches/"+batch, cookie, nil); rr.Code != 204 {
		t.Fatalf("batch delete: %d %s", rr.Code, rr.Body.String())
	}
	for _, k := range []string{current, "custom/batch.jpg"} {
		if _, err := e.store.Get(ctx, k, 1024); !errors.Is(err, storage.ErrNotFound) {
			t.Errorf("page %q left after batch delete: %v", k, err)
		}
	}
	var count int
	if err := e.pool.QueryRow(ctx, `SELECT count(*) FROM document_pages WHERE owner_id=$1`, sub).Scan(&count); err != nil || count != 0 {
		t.Fatalf("page metadata count: %d %v", count, err)
	}
}

func TestPaperPageLegacyReadAndCleanup(t *testing.T) {
	ctx := context.Background()
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("teacher_paper_pages", "teacher")
	e.execPageFixture(`INSERT INTO papers(id,owner_id,title,status,page_count,source_files,created_at,updated_at)
		VALUES('paper-old',$1,'历史卷','done',1,'[]',now(),now())`, owner)
	e.execPageFixture(`INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,width_px,height_px,full_image_key,preview_image_key)
		VALUES ('paper-page','paper','paper-old','paper-old',1,800,1000,'custom/paper.jpg','custom/missing.jpg')`)
	keys := []string{"custom/paper.jpg", "pages/paper/paper-old/1-preview.jpg", assets.PageKey("paper", "paper-old", 1, "full")}
	for _, key := range keys {
		if err := e.store.Put(ctx, key, []byte(key)); err != nil {
			t.Fatal(err)
		}
	}
	for res, want := range map[string]string{"full": keys[0], "preview": keys[1]} {
		rr := e.doJSON(http.MethodGet, "/api/papers/paper-old/pages/1?resolution="+res, cookie, nil)
		if rr.Code != 200 || rr.Body.String() != want {
			t.Fatalf("paper page %q: %d %s", res, rr.Code, rr.Body.String())
		}
	}
	if rr := e.doJSON(http.MethodDelete, "/api/papers/paper-old", cookie, nil); rr.Code != 204 {
		t.Fatalf("paper delete: %d %s", rr.Code, rr.Body.String())
	}
	for _, k := range keys {
		if _, err := e.store.Get(ctx, k, 1024); !errors.Is(err, storage.ErrNotFound) {
			t.Errorf("paper page %q left after delete: %v", k, err)
		}
	}
}
