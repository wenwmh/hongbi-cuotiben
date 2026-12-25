package grading

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestPDFClientStreamingAnnotatePageCountAndSemaphore verifies P1-2:
// Annotate & PageCount stream valid multipart payloads via io.Pipe and respect concurrency semaphore bounds.
func TestPDFClientStreamingAnnotatePageCountAndSemaphore(t *testing.T) {
	var inFlight atomic.Int32
	var maxInFlight atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inFlight.Add(1)
		defer inFlight.Add(-1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		f, _, err := r.FormFile("file")
		if err != nil {
			http.Error(w, "missing file", http.StatusBadRequest)
			return
		}
		data, _ := io.ReadAll(f)
		_ = f.Close()
		if len(data) == 0 {
			http.Error(w, "empty file", http.StatusBadRequest)
			return
		}
		switch r.URL.Path {
		case "/pdf/annotate":
			time.Sleep(40 * time.Millisecond)
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = w.Write([]byte("%PDF-1.7\nannotated"))
		case "/pdf/info":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"page_count":3}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client, err := NewPDFClient(srv.URL, "")
	if err != nil {
		t.Fatalf("NewPDFClient: %v", err)
	}
	client.sem = make(chan struct{}, 2)

	ctx := context.Background()
	pages, err := client.PageCount(ctx, []byte("%PDF-1.7\nbody"), "application/pdf")
	if err != nil || pages != 3 {
		t.Fatalf("PageCount = (%d, %v), want (3, nil)", pages, err)
	}

	var wg sync.WaitGroup
	hdr := "Header"
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			out, err := client.Annotate(ctx, []byte("%PDF-1.7\nbody"), "application/pdf", []PDFAnnotation{{Page: 1, Text: "ok"}}, &hdr)
			if err != nil || string(out) != "%PDF-1.7\nannotated" {
				t.Errorf("Annotate failed: err=%v out=%q", err, string(out))
			}
		}()
	}
	wg.Wait()
	if got := maxInFlight.Load(); got > 2 {
		t.Fatalf("semaphore failed to bound concurrency to 2, saw maxInFlight=%d", got)
	}
}
