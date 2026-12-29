package grading_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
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
