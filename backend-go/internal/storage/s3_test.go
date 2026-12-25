package storage

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeS3Server struct {
	mu          sync.RWMutex
	objects     map[string][]byte
	bucket      string
	region      string
	accessKey   string
	secretKey   string
	sessionTok  string
	pathStyle   bool
	virtualHost string
	forceStatus int
}

var authHeaderRe = regexp.MustCompile(`^AWS4-HMAC-SHA256 Credential=([^/]+)/(\d{8})/([^/]+)/s3/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$`)

func (f *fakeS3Server) verifySigV4(r *http.Request, body []byte) error {
	auth := r.Header.Get("Authorization")
	m := authHeaderRe.FindStringSubmatch(auth)
	if len(m) != 6 {
		return fmt.Errorf("malformed Authorization header: %q", auth)
	}
	ak, dateStamp, region, signedHdrsRaw, gotSig := m[1], m[2], m[3], m[4], m[5]
	if ak != f.accessKey || region != f.region {
		return fmt.Errorf("credential mismatch: ak=%s region=%s", ak, region)
	}
	amzDate := r.Header.Get("X-Amz-Date")
	if !strings.HasPrefix(amzDate, dateStamp+"T") || !strings.HasSuffix(amzDate, "Z") {
		return fmt.Errorf("invalid X-Amz-Date %q for dateStamp %q", amzDate, dateStamp)
	}
	if f.sessionTok != "" && r.Header.Get("X-Amz-Security-Token") != f.sessionTok {
		return fmt.Errorf("missing or invalid X-Amz-Security-Token")
	}

	wantBodyHash := sha256HexBytes(body)
	gotBodyHash := r.Header.Get("X-Amz-Content-Sha256")
	if gotBodyHash != wantBodyHash {
		return fmt.Errorf("X-Amz-Content-Sha256 mismatch: got %s want %s", gotBodyHash, wantBodyHash)
	}

	signedNames := strings.Split(signedHdrsRaw, ";")
	var canHeaders strings.Builder
	for _, name := range signedNames {
		var val string
		if name == "host" {
			val = r.Host
		} else {
			val = r.Header.Get(name)
		}
		if val == "" {
			return fmt.Errorf("signed header %q missing on wire", name)
		}
		canHeaders.WriteString(name)
		canHeaders.WriteByte(':')
		canHeaders.WriteString(collapseHeaderWhitespace(val))
		canHeaders.WriteByte('\n')
	}

	rawURI := r.URL.EscapedPath()
	if rawURI == "" {
		rawURI = "/"
	}
	canQuery := canonicalQueryString(r.URL.Query())
	canReq := strings.Join([]string{
		r.Method, rawURI, canQuery, canHeaders.String(), signedHdrsRaw, gotBodyHash,
	}, "\n")
	scope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, region)
	sts := strings.Join([]string{"AWS4-HMAC-SHA256", amzDate, scope, sha256HexBytes([]byte(canReq))}, "\n")

	kDate := hmac.New(sha256.New, []byte("AWS4"+f.secretKey))
	kDate.Write([]byte(dateStamp))
	kReg := hmac.New(sha256.New, kDate.Sum(nil))
	kReg.Write([]byte(region))
	kSvc := hmac.New(sha256.New, kReg.Sum(nil))
	kSvc.Write([]byte("s3"))
	kSign := hmac.New(sha256.New, kSvc.Sum(nil))
	kSign.Write([]byte("aws4_request"))
	mac := hmac.New(sha256.New, kSign.Sum(nil))
	mac.Write([]byte(sts))
	wantSig := hex.EncodeToString(mac.Sum(nil))
	if gotSig != wantSig {
		return fmt.Errorf("signature mismatch: got %s want %s", gotSig, wantSig)
	}
	return nil
}

func (f *fakeS3Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, "read body error", http.StatusBadRequest)
		return
	}
	if err := f.verifySigV4(r, body); err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}

	f.mu.RLock()
	forced := f.forceStatus
	f.mu.RUnlock()
	if forced != 0 {
		http.Error(w, "forced upstream failure "+f.secretKey, forced)
		return
	}

	var objKey string
	if f.pathStyle {
		pfx := "/" + f.bucket + "/"
		if !strings.HasPrefix(r.URL.Path, pfx) {
			http.Error(w, "invalid path-style bucket prefix", http.StatusBadRequest)
			return
		}
		objKey = strings.TrimPrefix(r.URL.Path, pfx)
	} else {
		if r.Host != f.virtualHost {
			http.Error(w, fmt.Sprintf("expected virtual host %s, got %s", f.virtualHost, r.Host), http.StatusBadRequest)
			return
		}
		objKey = strings.TrimPrefix(r.URL.Path, "/")
	}

	switch r.Method {
	case http.MethodPut:
		f.mu.Lock()
		cp := append([]byte(nil), body...)
		f.objects[objKey] = cp
		f.mu.Unlock()
		w.Header().Set("ETag", `"`+sha256HexBytes(body)[:16]+`"`)
		w.WriteHeader(http.StatusOK)

	case http.MethodHead, http.MethodGet:
		f.mu.RLock()
		data, ok := f.objects[objKey]
		f.mu.RUnlock()
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("ETag", `"`+sha256HexBytes(data)[:16]+`"`)
		if rng := r.Header.Get("Range"); rng != "" && r.Method == http.MethodGet && strings.HasPrefix(rng, "bytes=") {
			spec := strings.TrimPrefix(rng, "bytes=")
			parts := strings.SplitN(spec, "-", 2)
			start, _ := strconv.Atoi(parts[0])
			end := len(data) - 1
			if len(parts) == 2 && parts[1] != "" {
				if e, eErr := strconv.Atoi(parts[1]); eErr == nil && e < len(data) {
					end = e
				}
			}
			if start < 0 || start >= len(data) || start > end {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			slice := data[start : end+1]
			w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(slice)
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(data)
		}

	case http.MethodDelete:
		f.mu.Lock()
		delete(f.objects, objKey)
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func TestS3Store_PathStyleAndVirtualHostSigV4Lifecycle(t *testing.T) {
	const (
		ak     = "AKIAIOSFODNN7EXAMPLE"
		sk     = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
		tok    = "AQoDYXdzEJr-test-session-token"
		bucket = "hongbi-prod"
		region = "ap-east-1"
	)
	fixedNow := time.Date(2026, 12, 25, 4, 30, 0, 0, time.UTC)

	for _, tc := range []struct {
		name      string
		pathStyle bool
		prefix    string
	}{
		{name: "path-style-with-prefix", pathStyle: true, prefix: "prod/v4"},
		{name: "virtual-hosted-style", pathStyle: false, prefix: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeS3Server{
				objects:     make(map[string][]byte),
				bucket:      bucket,
				region:      region,
				accessKey:   ak,
				secretKey:   sk,
				sessionTok:  tok,
				pathStyle:   tc.pathStyle,
				virtualHost: bucket + ".s3.hongbi.internal",
			}
			ts := httptest.NewServer(fake)
			defer ts.Close()

			endpoint := ts.URL
			client := ts.Client()
			if !tc.pathStyle {
				endpoint = "http://s3.hongbi.internal"
				targetAddr := ts.Listener.Addr().String()
				client = &http.Client{
					Transport: &http.Transport{
						DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
							return (&net.Dialer{}).DialContext(ctx, "tcp", targetAddr)
						},
					},
				}
			}

			store, err := NewS3Store(S3Config{
				Endpoint:        endpoint,
				Region:          region,
				Bucket:          bucket,
				Prefix:          tc.prefix,
				PathStyle:       tc.pathStyle,
				AccessKeyID:     ak,
				SecretAccessKey: sk,
				SessionToken:    tok,
				HTTPClient:      client,
				NowFunc:         func() time.Time { return fixedNow },
			})
			if err != nil {
				t.Fatalf("NewS3Store: %v", err)
			}

			ctx := context.Background()
			key := "papers/p-101/source-0.pdf"
			payload := []byte("%PDF-1.7 s3 sigv4 verified payload")

			if exists, err := store.Exists(ctx, key); err != nil || exists {
				t.Fatalf("expected Exists=false before Put, got exists=%v err=%v", exists, err)
			}
			if _, err := store.Get(ctx, key, 1024); !errors.Is(err, ErrNotFound) {
				t.Fatalf("expected ErrNotFound on missing key, got %v", err)
			}

			if err := store.Put(ctx, key, payload); err != nil {
				t.Fatalf("Put: %v", err)
			}
			st, err := store.Stat(ctx, key)
			if err != nil || st.Size != int64(len(payload)) {
				t.Fatalf("Stat mismatch: st=%+v err=%v", st, err)
			}
			got, err := store.Get(ctx, key, 1024)
			if err != nil || !bytes.Equal(got, payload) {
				t.Fatalf("Get mismatch: got=%q err=%v", got, err)
			}
			if _, err := store.Get(ctx, key, 10); !errors.Is(err, ErrByteBudget) {
				t.Fatalf("expected ErrByteBudget on small maxBytes, got %v", err)
			}

			// Large PutStream (>256 KiB spills to temp file + SHA-256) + OpenRead sniff/rewind/range-seek.
			largeKey := "submissions/sub-9/page-full.bin"
			largeData := bytes.Repeat([]byte("0123456789abcdef"), 24*1024) // 384 KiB
			if err := store.PutStream(ctx, largeKey, bytes.NewReader(largeData), 512*1024); err != nil {
				t.Fatalf("PutStream large: %v", err)
			}
			if err := store.PutStream(ctx, "submissions/over.bin", bytes.NewReader(largeData), 100*1024); !errors.Is(err, ErrByteBudget) {
				t.Fatalf("expected ErrByteBudget from PutStream, got %v", err)
			}

			rc, sz, err := store.OpenRead(ctx, largeKey, 512*1024)
			if err != nil || sz != int64(len(largeData)) {
				t.Fatalf("OpenRead: sz=%d err=%v", sz, err)
			}
			sniff := make([]byte, 512)
			if _, err := io.ReadFull(rc, sniff); err != nil || !bytes.Equal(sniff, largeData[:512]) {
				t.Fatalf("OpenRead sniff failed: %v", err)
			}
			if _, err := rc.Seek(0, io.SeekStart); err != nil {
				t.Fatalf("OpenRead Seek(0,0): %v", err)
			}
			// Also test ranged seek past 64 KiB head buffer!
			farPos := int64(200 * 1024)
			if _, err := rc.Seek(farPos, io.SeekStart); err != nil {
				t.Fatalf("OpenRead Seek farPos: %v", err)
			}
			tail, err := io.ReadAll(rc)
			if err != nil || !bytes.Equal(tail, largeData[farPos:]) {
				t.Fatalf("OpenRead ranged read mismatch: len=%d err=%v", len(tail), err)
			}
			_ = rc.Close()

			// Delete + idempotent second Delete.
			if err := store.Delete(ctx, key); err != nil {
				t.Fatalf("Delete: %v", err)
			}
			if err := store.Delete(ctx, key); err != nil {
				t.Fatalf("idempotent Delete: %v", err)
			}
			if _, err := store.Stat(ctx, key); !errors.Is(err, ErrNotFound) {
				t.Fatalf("expected ErrNotFound after Delete, got %v", err)
			}

			// Upstream HTTP 500 must fail cleanly and NEVER leak AccessKey / SecretKey / SessionToken!
			fake.mu.Lock()
			fake.forceStatus = http.StatusInternalServerError
			fake.mu.Unlock()
			for _, opErr := range []error{
				store.Put(ctx, key, payload),
				func() error { _, e := store.Get(ctx, largeKey, 512*1024); return e }(),
				func() error { _, _, e := store.OpenRead(ctx, largeKey, 512*1024); return e }(),
				store.Delete(ctx, largeKey),
			} {
				if opErr == nil {
					t.Fatal("expected error on HTTP 500")
				}
				msg := opErr.Error()
				if strings.Contains(msg, ak) || strings.Contains(msg, sk) || strings.Contains(msg, tok) {
					t.Fatalf("error message leaked S3 credentials: %q", msg)
				}
			}
		})
	}
}

func TestS3Store_ConfigValidationAndKeyTraversalGuards(t *testing.T) {
	const sk = "top-secret-s3-key-never-leak"
	badCfgs := []S3Config{
		{AccessKeyID: "ak", SecretAccessKey: sk},
		{Bucket: "../escape", AccessKeyID: "ak", SecretAccessKey: sk},
		{Bucket: "valid-bucket", AccessKeyID: "", SecretAccessKey: sk},
		{Bucket: "valid-bucket", AccessKeyID: "ak", SecretAccessKey: ""},
		{Bucket: "valid-bucket", AccessKeyID: "ak", SecretAccessKey: sk, Endpoint: "ftp://bad.host"},
		{Bucket: "valid-bucket", AccessKeyID: "ak", SecretAccessKey: sk, Endpoint: "http://ak:" + sk + "@minio:9000"},
		{Bucket: "valid-bucket", AccessKeyID: "ak", SecretAccessKey: sk, Prefix: "../escape"},
	}
	for i, cfg := range badCfgs {
		_, err := NewS3Store(cfg)
		if err == nil {
			t.Fatalf("case %d: expected NewS3Store config validation error", i)
		}
		if strings.Contains(err.Error(), sk) {
			t.Fatalf("case %d: config error leaked secret key: %v", i, err)
		}
	}

	s, err := NewS3Store(S3Config{
		Endpoint:        "http://127.0.0.1:1",
		Bucket:          "valid-bucket",
		PathStyle:       true,
		AccessKeyID:     "ak",
		SecretAccessKey: sk,
	})
	if err != nil {
		t.Fatalf("NewS3Store: %v", err)
	}
	ctx := context.Background()
	for _, badKey := range []string{"", "../etc/passwd", "a/../b", "/abs/path", "dir\\file"} {
		if err := s.Put(ctx, badKey, []byte("x")); !errors.Is(err, ErrInvalidKey) {
			t.Fatalf("Put(%q) expected ErrInvalidKey, got %v", badKey, err)
		}
		if _, err := s.Get(ctx, badKey, 1024); !errors.Is(err, ErrInvalidKey) {
			t.Fatalf("Get(%q) expected ErrInvalidKey, got %v", badKey, err)
		}
		if _, _, err := s.OpenRead(ctx, badKey, 1024); !errors.Is(err, ErrInvalidKey) {
			t.Fatalf("OpenRead(%q) expected ErrInvalidKey, got %v", badKey, err)
		}
		if err := s.Delete(ctx, badKey); !errors.Is(err, ErrInvalidKey) {
			t.Fatalf("Delete(%q) expected ErrInvalidKey, got %v", badKey, err)
		}
	}
}
