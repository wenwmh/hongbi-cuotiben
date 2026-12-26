package classroom_test

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func (u uxClass) archivePath() string {
	return "/api/student/classes/" + u.class.ID + "/feedback-archive.zip"
}

func (u uxClass) checkClean() {
	u.t.Helper()
	checkSpoolClean(u.t, u.storeDir)
}

func checkSpoolClean(t *testing.T, dir string) {
	t.Helper()
	files, err := os.ReadDir(filepath.Join(dir, "feedback-spool"))
	if err != nil || len(files) != 0 {
		t.Fatalf("feedback spool: %v %v", files, err)
	}
}

func (u uxClass) coldReport(hook func()) {
	u.report("测验", "student_one", "returned", true, false, 0)
	if err := u.store.Put(context.Background(), "test.pdf", tinyPDF); err != nil {
		u.t.Fatal(err)
	}
	u.mustExec(`UPDATE submissions SET export_key=NULL,page_count=1,
 source_files='[{"key":"test.pdf","name":"test.pdf","mime":"application/pdf","bytes":50}]'`)
	u.mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
 SELECT 'result', id, 0, '1', 1, '[1]', 'wrong', 0, 1, 'ok', '', 'SECRET', now() FROM submissions`)
	u.mu.Lock()
	u.onAnnotate = hook
	u.mu.Unlock()
}

func TestArchiveRechecksMembershipAndSession_PG16(t *testing.T) {
	for _, tc := range []struct {
		sql    string
		status int
	}{
		{"DELETE FROM memberships", 403},
		{"UPDATE users SET auth_version=auth_version+1 WHERE id='student_one'", 401},
	} {
		t.Run(http.StatusText(tc.status), func(t *testing.T) {
			u := newUXClass(t)
			u.coldReport(func() {
				if _, err := u.pg.Pool.Exec(context.Background(), tc.sql); err != nil {
					t.Error(err)
				}
			})
			r := u.get(u.archivePath()+"?part=start", u.student, tc.status)
			calls := u.lastAnnotateMarks()
			if len(calls) != 1 || len(calls[0].Marks) != 1 || strings.Contains(calls[0].Marks[0].Text, "SECRET") {
				t.Fatalf("compact marks: %v", calls)
			}
			if r.Header().Get("Content-Disposition") != "" || bytes.HasPrefix(r.Body.Bytes(), []byte("PK")) {
				t.Fatal("ZIP committed before final authorization")
			}
			u.checkClean()
		})
	}
}

func TestArchiveBusyCancelAndRetry_PG16(t *testing.T) {
	u := newUXClass(t)
	started, release := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	defer unblock()
	u.coldReport(func() {
		close(started)
		<-release
	})
	u.join(u.other)
	u.report("练习", "student_two", "returned", true, false, 0)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := newRawJSONReq("GET", u.archivePath(), "", u.student).WithContext(ctx)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- serveReq(u.classroomFixture, req) }()
	select {
	case <-started:
	case rec := <-done:
		t.Fatalf("ended before render: %d %s", rec.Code, rec.Body)
	case <-time.After(10 * time.Second):
		t.Fatal("render did not start")
	}
	busy := u.get(u.archivePath(), u.student, 503)
	u.get(u.archivePath()+"?part=start", u.other, 503)
	if busy.Header().Get("Retry-After") == "" || busy.Header().Get("Content-Disposition") != "" {
		t.Fatal(busy.Header())
	}
	cancel()
	select {
	case rec := <-done:
		if rec.Code != 499 || rec.Header().Get("Content-Disposition") != "" {
			t.Fatalf("cancel: %d %s", rec.Code, rec.Body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("download blocked on detached singleflight")
	}
	u.checkClean()
	unblock()
	// Only the cancelled render consumed a start. Both busy requests failed
	// before admission, including the other student's first attempt.
	u.get(u.archivePath()+"?part=start", u.student, 200)
	u.get(u.archivePath(), u.student, 200)
	u.checkClean()
	u.get(u.archivePath(), u.student, 429)
	u.checkStartQuota(u.other)
}

func (u uxClass) checkStartQuota(student *http.Cookie) {
	u.t.Helper()
	for _, suffix := range []string{"?part=start", "", "?part=start"} {
		u.get(u.archivePath()+suffix, student, 200)
	}
	u.get(u.archivePath(), student, 429)
}

func TestArchivePartsAndSizeLimit_PG16(t *testing.T) {
	u := newUXClass(t)
	// Six sparse PDFs straddle the 48 MiB threshold at each boundary.
	const parts = 6
	u.setClock(u.now())
	for age := range parts {
		u.report(fmt.Sprintf("作业%d", age), "student_one", "returned", true, false, age)
	}
	files, err := filepath.Glob(filepath.Join(u.storeDir, "exports", "*", "compact-cached.pdf"))
	if err != nil || len(files) != parts {
		t.Fatal(files, err)
	}
	for _, name := range files {
		if err := os.Truncate(name, 25<<20); err != nil {
			t.Fatal(err)
		}
	}
	path := u.archivePath() + "?part="
	for _, invalid := range []string{"", "1", "start&part=start"} {
		u.get(path+invalid, u.student, 400)
	}
	readPart := func(token string, index int) string {
		rec := u.get(path+token, u.student, 200)
		zr, err := zip.NewReader(bytes.NewReader(rec.Body.Bytes()), int64(rec.Body.Len()))
		if err != nil || len(zr.File) != 2 || rec.Header().Get("X-Archive-Count") != "1" {
			t.Fatalf("part %d: %v, %v", index, err, rec.Header())
		}
		if zr.File[0].Name != fmt.Sprintf("%02d_作业%d_成绩单.pdf", index+1, index) {
			t.Fatal(zr.File[0].Name)
		}
		manifest, err := zr.File[1].Open()
		if err != nil {
			t.Fatal(err)
		}
		defer manifest.Close()
		data, err := io.ReadAll(manifest)
		if err != nil || !strings.Contains(string(data), fmt.Sprintf("%02d\t作业%d", index+1, index)) || strings.Count(string(data), "\tcompact\n") != 1 {
			t.Fatalf("manifest: %s %v", data, err)
		}
		u.checkClean()
		return rec.Header().Get("X-Archive-Next")
	}
	token := "start"
	for i := range parts {
		next := readPart(token, i)
		if (next == "") != (i == parts-1) {
			t.Fatalf("part %d: unexpected continuation %q", i, next)
		}
		if next != "" {
			token = next
		}
	}
	// Replaying the last continuation still counts. Use tiny cache entries
	// for these retries while retaining the same ordered snapshot.
	for _, name := range files {
		if err := os.Truncate(name, 32); err != nil {
			t.Fatal(err)
		}
	}
	for i := parts - 1; i < 60; i++ {
		u.get(path+token, u.student, 200)
	}
	u.get(path+token, u.student, 429)
	u.get(path+"start", u.student, 200)
	u.get(u.archivePath(), u.student, 200)
	u.get(path+"start", u.student, 429)
	u.mustExec("UPDATE batches SET show_answers=true")
	u.get(path+token, u.student, 409)
}

// Cancel during transfer, after authorization, while the spool is still held.
type cancelArchiveWriter struct {
	*httptest.ResponseRecorder
	cancel context.CancelFunc
}

func (w cancelArchiveWriter) Write(data []byte) (int, error) {
	w.cancel()
	return w.ResponseRecorder.Write(data)
}

func TestArchiveTransferCancel_PG16(t *testing.T) {
	u := newUXClass(t)
	u.report("数学", "student_one", "returned", true, false, 0)
	if err := u.store.Put(context.Background(), "test.pdf", bytes.Repeat([]byte("01234567"), 32768)); err != nil {
		t.Fatal(err)
	}
	u.mustExec("UPDATE submissions SET export_key='test.pdf'")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := newRawJSONReq("GET", u.archivePath(), "", u.student).WithContext(ctx)
	w := cancelArchiveWriter{httptest.NewRecorder(), cancel}
	u.srv.Handler().ServeHTTP(w, req)
	if w.Body.Len() == 0 || w.Body.Len() > 32<<10 {
		t.Fatalf("expected streaming to stop after one chunk, sent %d", w.Body.Len())
	}
	u.checkClean()
	u.get(u.archivePath(), u.student, 200)
	u.checkClean()
}
