package classroom_test

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Use the checked-out package directory in local tests, or a mounted work
// volume for the read-only Compose core. Never put fixtures in the tmpfs.
func archiveVolumeFixture(t *testing.T, pyURL string) uxClass {
	base := os.Getenv("ARCHIVE_TEST_VOLUME")
	if base == "" {
		base = "."
	}
	dir, err := os.MkdirTemp(base, "archive-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return setupUXClass(t, classroomFixtureAt(t, false, dir, pyURL))
}

// Six independent grayscale scans (~6.3 MiB) with a real PDF page tree,
// image streams and xref. Random pixels resist the annotator's compression.
func sixPagePDF() []byte {
	var buf bytes.Buffer
	buf.WriteString("%PDF-1.4\n")
	var offsets []int
	object := func(body string) {
		offsets = append(offsets, buf.Len())
		fmt.Fprintf(&buf, "%d 0 obj\n%s\nendobj\n", len(offsets), body)
	}
	object("<< /Type /Catalog /Pages 2 0 R >>")
	object("<< /Type /Pages /Count 6 /Kids [3 0 R 6 0 R 9 0 R 12 0 R 15 0 R 18 0 R] >>")
	rng := rand.New(rand.NewSource(147))
	pixels := make([]byte, 1000*1100)
	const draw = "q 600 0 0 800 0 0 cm /Scan Do Q"
	for i := range 6 {
		object(fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Scan %d 0 R >> >> /Contents %d 0 R >>", 4+i*3, 5+i*3))
		_, _ = rng.Read(pixels)
		object(fmt.Sprintf("<< /Type /XObject /Subtype /Image /Width 1000 /Height 1100 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length %d >>\nstream\n%s\nendstream", len(pixels), pixels))
		object(fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(draw), draw))
	}
	xref := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n0000000000 65535 f \n", len(offsets)+1)
	for _, offset := range offsets {
		fmt.Fprintf(&buf, "%010d 00000 n \n", offset)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offsets)+1, xref)
	return buf.Bytes()
}

func TestArchiveOver64MiB_PG16(t *testing.T) {
	u := newUXClass(t)
	t.Setenv("TMPDIR", filepath.Join(u.storeDir, "missing"))
	for age := range 12 {
		u.report(fmt.Sprintf("练习%d", age), "student_one", "returned", true, false, age)
	}
	if err := u.store.Put(context.Background(), "scans.pdf", sixPagePDF()); err != nil {
		t.Fatal(err)
	}
	u.mustExec("UPDATE submissions SET export_key='scans.pdf'")
	server := httptest.NewServer(u.srv.Handler())
	defer server.Close()
	u.verifyArchive(server.URL, 12, "warm")

	// Force the last report past the real cap, including ZIP overhead.
	if err := os.Truncate(filepath.Join(u.storeDir, "scans.pdf"), 32<<20); err != nil {
		t.Fatal(err)
	}
	r := u.get(u.archivePath(), u.student, 413)
	if r.Header().Get("Content-Disposition") != "" || !bytes.Contains(r.Body.Bytes(), []byte("分批下载")) {
		t.Fatalf("overflow: %v %s", r.Header(), r.Body)
	}
	u.checkClean()
}

// Set ARCHIVE_TEST_PY_URL to the real py-tools HTTP or unix:// endpoint.
// With ARCHIVE_TEST_CADDY_URL, route through Caddyfile.prod to this core:8083.
func TestArchiveMultiPageColdWarm_PG16(t *testing.T) {
	pyURL := os.Getenv("ARCHIVE_TEST_PY_URL")
	if pyURL == "" {
		t.Skip("set ARCHIVE_TEST_PY_URL for real PDF rendering")
	}
	u := archiveVolumeFixture(t, pyURL)
	for age := range 51 {
		u.report(fmt.Sprintf("练习%d", age), "student_one", "returned", true, false, age)
	}
	pdf := sixPagePDF()
	if err := u.store.Put(context.Background(), "scans.pdf", pdf); err != nil {
		t.Fatal(err)
	}
	u.mustExec(`UPDATE submissions SET export_key=NULL, page_count=6, source_files=$1::jsonb`,
		fmt.Sprintf(`[{"key":"scans.pdf","name":"scans.pdf","mime":"application/pdf","bytes":%d}]`, len(pdf)))
	u.mustExec(`INSERT INTO question_results (id,submission_id,order_index,question_no,page,pages,verdict,score,max_score,status,student_answer_latex,comment,updated_at)
 SELECT id||'-'||n,id,n,n::text,1+n/2,jsonb_build_array(1+n/2),'wrong',0,1,'ok','','SECRET',now()
 FROM submissions CROSS JOIN generate_series(0,11) AS n`)
	server := httptest.NewUnstartedServer(u.srv.Handler())
	base := os.Getenv("ARCHIVE_TEST_CADDY_URL")
	if base != "" {
		_ = server.Listener.Close()
		ln, err := net.Listen("tcp", ":8083")
		if err != nil {
			t.Fatal(err)
		}
		server.Listener = ln
	}
	server.Config.WriteTimeout = 180 * time.Second
	server.Start()
	defer server.Close()
	if base == "" {
		base = server.URL
	}
	for _, phase := range []string{"cold", "warm"} {
		u.verifyArchive(base, 50, phase)
		var cached int
		if err := u.pg.Pool.QueryRow(context.Background(), "SELECT count(*) FROM submissions WHERE export_key IS NOT NULL").Scan(&cached); err != nil || cached != 50 {
			t.Fatalf("cached=%d err=%v", cached, err)
		}
	}
}

func (u uxClass) verifyArchive(base string, count int, phase string) {
	t := u.t
	t.Helper()
	out, err := os.CreateTemp(u.storeDir, "client-*.zip")
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(out.Name())
	defer out.Close()
	req, err := http.NewRequest("GET", base+u.archivePath(), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(u.student)
	start := time.Now()
	first := make(chan time.Duration, 1)
	trace := &httptrace.ClientTrace{GotFirstResponseByte: func() { first <- time.Since(start) }}
	resp, err := http.DefaultClient.Do(req.WithContext(httptrace.WithClientTrace(req.Context(), trace)))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		t.Fatalf("%s: %d %s", phase, resp.StatusCode, msg)
	}
	size, err := io.Copy(out, resp.Body)
	if err != nil || size != resp.ContentLength || size <= 64<<20 {
		t.Fatalf("size=%d want=%d err=%v", size, resp.ContentLength, err)
	}
	// One append-only spool, finalized before the first byte.
	t.Logf("%s HTTP 200 first=%v total=%v ZIP/peak spool=%d B", phase, <-first, time.Since(start), size)
	zr, err := zip.NewReader(out, size)
	if err != nil || len(zr.File) != count+1 || zr.File[0].Name != "00_汇总清单.txt" {
		t.Fatalf("invalid archive: %v", err)
	}
	for i, file := range zr.File {
		if i > 0 && file.Name != fmt.Sprintf("%02d_练习%d_成绩单.pdf", i, i-1) {
			t.Fatal(file.Name)
		}
		src, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		_, err = io.Copy(io.Discard, src) // read to EOF checks CRC32
		_ = src.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	u.checkClean()
}
