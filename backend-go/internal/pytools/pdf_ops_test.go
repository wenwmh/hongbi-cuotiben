package pytools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPDFAnnotateMultipartBinaryAndJSON(t *testing.T) {
	var seenHeader string
	var seenMime string
	var seenAnns []PDFAnnotation
	var seenFile []byte

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/pdf/annotate" {
			http.NotFound(w, r)
			return
		}
		mr, err := r.MultipartReader()
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			data, _ := io.ReadAll(part)
			switch part.FormName() {
			case "mime":
				seenMime = string(data)
			case "header":
				seenHeader = string(data)
			case "annotations":
				_ = json.Unmarshal(data, &seenAnns)
			case "file":
				seenFile = data
			}
		}
		if seenHeader == "json-mode" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{
				"pdf": base64.StdEncoding.EncodeToString([]byte("%PDF-1.7 json-ok")),
			})
			return
		}
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write([]byte("%PDF-1.7 annotated"))
	}))
	defer srv.Close()

	c, err := NewClient(Config{BaseURL: srv.URL, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	y := 120.5
	hdr := "试卷批注"
	out, err := c.PDFAnnotate(context.Background(), []byte("%PDF-1.4 raw"), "application/pdf", []PDFAnnotation{
		{Page: 1, AnchorY: &y, Text: "✓ 5/5"},
	}, &hdr)
	if err != nil {
		t.Fatalf("PDFAnnotate binary failed: %v", err)
	}
	if string(out) != "%PDF-1.7 annotated" {
		t.Fatalf("unexpected pdf output: %q", string(out))
	}
	if seenMime != "application/pdf" || seenHeader != "试卷批注" || len(seenAnns) != 1 || string(seenFile) != "%PDF-1.4 raw" {
		t.Fatalf("unexpected multipart fields: mime=%q header=%q anns=%+v file=%q", seenMime, seenHeader, seenAnns, string(seenFile))
	}

	hdrJSON := "json-mode"
	outJSON, err := c.PDFAnnotate(context.Background(), []byte("%PDF-1.4 raw"), "application/pdf", nil, &hdrJSON)
	if err != nil {
		t.Fatalf("PDFAnnotate json fallback failed: %v", err)
	}
	if string(outJSON) != "%PDF-1.7 json-ok" {
		t.Fatalf("unexpected json pdf output: %q", string(outJSON))
	}
}

func TestPDFMergeAndRetry503AndSanitizeError(t *testing.T) {
	origDelays := retry503Delays
	retry503Delays = []time.Duration{5 * time.Millisecond, 5 * time.Millisecond}
	defer func() { retry503Delays = origDelays }()

	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if r.URL.Path == "/pdf/merge" && n == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"detail":"busy"}`))
			return
		}
		if r.URL.Path == "/pdf/merge" && n == 2 {
			mr, err := r.MultipartReader()
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			var count int
			for {
				p, err := mr.NextPart()
				if errors.Is(err, io.EOF) {
					break
				}
				if p.FormName() == "files" {
					_, _ = io.ReadAll(p)
					count++
				}
			}
			if count != 2 {
				http.Error(w, "expected 2 files", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = w.Write([]byte("%PDF-1.7 merged-2"))
			return
		}
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"detail":"bad\u0007pdf\ninput","error_code":"BAD_PDF"}`))
	}))
	defer srv.Close()

	c, err := NewClient(Config{BaseURL: srv.URL, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	merged, err := c.PDFMerge(context.Background(), [][]byte{[]byte("%PDF-a"), []byte("%PDF-b")})
	if err != nil {
		t.Fatalf("PDFMerge failed: %v", err)
	}
	if string(merged) != "%PDF-1.7 merged-2" {
		t.Fatalf("unexpected merged pdf: %q", string(merged))
	}
	if calls.Load() != 2 {
		t.Fatalf("expected 2 calls with 503 retry, got %d", calls.Load())
	}

	_, err = c.PDFAnnotate(context.Background(), []byte("%PDF-bad"), "application/pdf", nil, nil)
	if err == nil {
		t.Fatal("expected error for 422")
	}
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 422 || apiErr.ErrorCode != "BAD_PDF" {
		t.Fatalf("expected structured APIError 422, got %v", err)
	}
	if strings.ContainsAny(apiErr.Detail, "\x07\n") || apiErr.Detail != "badpdfinput" {
		t.Fatalf("expected sanitized detail without control chars, got %q", apiErr.Detail)
	}
}

func TestPDFOpsInputLimits(t *testing.T) {
	c, err := NewClient(Config{BaseURL: "http://127.0.0.1:1"})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	if _, err := c.PDFAnnotate(context.Background(), nil, "application/pdf", nil, nil); err == nil {
		t.Fatal("expected error on empty PDFAnnotate input")
	}
	if _, err := c.PDFAnnotate(context.Background(), bytes.Repeat([]byte("a"), MaxPDFInputBytes+1), "application/pdf", nil, nil); err == nil {
		t.Fatal("expected error on >50MB PDFAnnotate input")
	}
	if _, err := c.PDFMerge(context.Background(), nil); err == nil {
		t.Fatal("expected error on empty PDFMerge list")
	}
	big := bytes.Repeat([]byte("a"), 45*1024*1024)
	if _, err := c.PDFMerge(context.Background(), [][]byte{big, big}); err == nil {
		t.Fatal("expected error on >80MB PDFMerge total")
	}
	// CRLF injection in mimeType must be rejected (R1 P2-3)
	if _, err := c.PDFAnnotate(context.Background(), []byte("%PDF-1.4"), "application/pdf\r\nX-Evil: 1", nil, nil); err == nil {
		t.Fatal("expected error on CRLF mimeType")
	}
}

func TestPDFOpsSanitizesTransportErrors(t *testing.T) {
	closedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadURL := closedSrv.URL
	closedSrv.Close()

	cli, err := NewClient(Config{BaseURL: deadURL})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer cli.Close()

	_, err = cli.PDFAnnotate(context.Background(), []byte("%PDF-1.4"), "application/pdf", nil, nil)
	if err == nil {
		t.Fatal("expected error connecting to closed server")
	}
	if strings.Contains(err.Error(), "127.0.0.1") || strings.Contains(err.Error(), "http://") {
		t.Fatalf("transport error leaked internal address: %v", err)
	}

	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(2 * time.Second):
		}
	}))
	defer slowSrv.Close()

	slowCli, err := NewClient(Config{BaseURL: slowSrv.URL})
	if err != nil {
		t.Fatalf("NewClient slow: %v", err)
	}
	defer slowCli.Close()

	tCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	_, err = slowCli.PDFMerge(tCtx, [][]byte{[]byte("%PDF-1.4")})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got %v", err)
	}
	if strings.Contains(err.Error(), "127.0.0.1") || strings.Contains(err.Error(), "http://") {
		t.Fatalf("timeout error leaked internal address: %v", err)
	}
}
