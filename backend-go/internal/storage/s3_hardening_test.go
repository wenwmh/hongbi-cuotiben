package storage

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func s3HardenFixedTime() time.Time { return time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC) }

func TestS3Store_PutStreamUsesConfiguredTempDirAndGetBodyRetry(t *testing.T) {
	customTmp := filepath.Join(t.TempDir(), "work-volume", "s3-spill")
	payload := bytes.Repeat([]byte("PDF-STREAM-BLOCK-"), 24*1024) // ~408 KiB > 256 KiB threshold

	var attempts atomic.Int32
	var sawSpillFile atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entries, _ := os.ReadDir(customTmp)
		if len(entries) > 0 {
			sawSpillFile.Store(true)
		}
		n := attempts.Add(1)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if !bytes.Equal(body, payload) {
			t.Errorf("attempt %d body length=%d want=%d", n, len(body), len(payload))
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	// Wrap transport to simulate one broken keep-alive connection before HTTP write, exercising req.GetBody rewind.
	baseTransport := srv.Client().Transport
	flakyClient := &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			if attempts.Load() == 0 && req.GetBody != nil {
				// Drain part of first body then simulate transport reset and replay via GetBody.
				_, _ = io.CopyN(io.Discard, req.Body, 1024)
				_ = req.Body.Close()
				fresh, err := req.GetBody()
				if err != nil {
					return nil, err
				}
				req.Body = fresh
			}
			return baseTransport.RoundTrip(req)
		}),
	}

	store, err := NewS3Store(S3Config{
		Endpoint:        srv.URL,
		Region:          "auto",
		Bucket:          "hongbi-prod",
		PathStyle:       true,
		AccessKeyID:     "AKIAHARDENTEST01",
		SecretAccessKey: "super-secret-harden-key-01",
		TempDir:         customTmp,
		HTTPClient:      flakyClient,
	})
	if err != nil {
		t.Fatalf("NewS3Store: %v", err)
	}

	if err := store.PutStream(context.Background(), "uploads/u1/large.pdf", bytes.NewReader(payload), DefaultMaxBytes); err != nil {
		t.Fatalf("PutStream: %v", err)
	}
	if !sawSpillFile.Load() {
		t.Fatalf("expected PutStream >256KiB to spill inside configured TempDir %s (not /tmp)", customTmp)
	}
	remaining, _ := os.ReadDir(customTmp)
	if len(remaining) != 0 {
		t.Fatalf("expected temporary spill file cleanup, found %d files", len(remaining))
	}
}

func TestS3Store_DefaultPortStripRedirectBlockAndIfMatch412(t *testing.T) {
	if got := normalizeS3EndpointHost("https", "acct.r2.cloudflarestorage.com:443"); got != "acct.r2.cloudflarestorage.com" {
		t.Fatalf("https :443 host = %q", got)
	}
	if got := normalizeS3EndpointHost("http", "minio.internal:80"); got != "minio.internal" {
		t.Fatalf("http :80 host = %q", got)
	}
	if got := normalizeS3EndpointHost("https", "[2001:db8::1]:443"); got != "[2001:db8::1]" {
		t.Fatalf("https ipv6 :443 host = %q", got)
	}
	if got := normalizeS3EndpointHost("http", "127.0.0.1:9000"); got != "127.0.0.1:9000" {
		t.Fatalf("non-default port host = %q", got)
	}

	data := bytes.Repeat([]byte("0123456789abcdef"), 8192) // 128 KiB > 64 KiB head buffer
	var mutateETag atomic.Bool
	var redirectHits atomic.Int32

	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/redirect-me") {
			http.Redirect(w, r, redirectTarget.URL+"/steal", http.StatusFound)
			return
		}
		if r.Header.Get("Range") != "" {
			if r.Header.Get("If-Match") != `"v1-etag"` {
				t.Errorf("expected ranged GET to carry If-Match \"v1-etag\", got %q", r.Header.Get("If-Match"))
			}
			if !strings.Contains(r.Header.Get("Authorization"), "if-match") {
				t.Errorf("expected If-Match to be included in SigV4 SignedHeaders: %s", r.Header.Get("Authorization"))
			}
			if mutateETag.Load() {
				w.WriteHeader(http.StatusPreconditionFailed)
				return
			}
		}
		w.Header().Set("ETag", `"v1-etag"`)
		http.ServeContent(w, r, "doc.bin", s3HardenFixedTime(), bytes.NewReader(data))
	}))
	defer srv.Close()

	// Supply custom HTTPClient WITHOUT CheckRedirect: NewS3Store must still block redirects.
	store, err := NewS3Store(S3Config{
		Endpoint:        srv.URL,
		Region:          "us-east-1",
		Bucket:          "hongbi-bucket",
		PathStyle:       true,
		AccessKeyID:     "AKIAHARDENTEST02",
		SecretAccessKey: "super-secret-harden-key-02",
		HTTPClient:      &http.Client{},
		NowFunc:         s3HardenFixedTime,
	})
	if err != nil {
		t.Fatalf("NewS3Store: %v", err)
	}

	if _, err := store.Get(context.Background(), "uploads/redirect-me", 1024); err == nil {
		t.Fatal("expected 302 redirect response to be rejected instead of followed")
	}
	if redirectHits.Load() != 0 {
		t.Fatalf("Signed Authorization leaked to redirect target (%d hits)", redirectHits.Load())
	}

	rc, _, err := store.OpenRead(context.Background(), "uploads/doc.bin", DefaultMaxBytes)
	if err != nil {
		t.Fatalf("OpenRead: %v", err)
	}
	defer rc.Close()

	// Seek beyond 64 KiB head buffer after concurrent ETag mutation -> must fail closed on 412.
	mutateETag.Store(true)
	if _, err := rc.Seek(90*1024, io.SeekStart); err != nil {
		t.Fatalf("Seek: %v", err)
	}
	buf := make([]byte, 32)
	if _, err := rc.Read(buf); err == nil || !strings.Contains(err.Error(), "412") {
		t.Fatalf("expected HTTP 412 concurrent modification error, got %v", err)
	}
	_ = errors.Is(err, io.EOF)
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return fn(r) }
