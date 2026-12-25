package storage

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	s3InMemoryPutThreshold = 256 * 1024
	s3SeekBufferMax        = 64 * 1024
)

// S3Config configures pure-Go S3 / MinIO / Cloudflare R2 compatible object storage.
type S3Config struct {
	Endpoint        string
	Region          string
	Bucket          string
	Prefix          string
	PathStyle       bool
	AccessKeyID     string
	SecretAccessKey string
	SessionToken    string
	TempDir         string
	HTTPClient      *http.Client
	NowFunc         func() time.Time
}

// ObjectStat holds metadata returned by S3Store.Stat (HEAD object).
type ObjectStat struct {
	Size        int64
	ETag        string
	ContentType string
}

// S3Store implements Store and StreamReader over HTTP/HTTPS with AWS Signature Version 4.
type S3Store struct {
	scheme    string
	host      string
	basePath  string
	bucket    string
	prefix    string
	pathStyle bool
	tempDir   string
	creds     s3Credentials
	client    *http.Client
	nowFn     func() time.Time
}

// NewS3Store validates S3Config and constructs an S3Store without leaking credentials on error.
func NewS3Store(cfg S3Config) (*S3Store, error) {
	bucket := strings.TrimSpace(cfg.Bucket)
	if bucket == "" {
		return nil, errors.New("s3 storage: S3_BUCKET is required")
	}
	if err := validateBucketName(bucket); err != nil {
		return nil, err
	}

	ak := strings.TrimSpace(cfg.AccessKeyID)
	sk := strings.TrimSpace(cfg.SecretAccessKey)
	if ak == "" || sk == "" {
		return nil, errors.New("s3 storage: S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required")
	}

	region := strings.TrimSpace(cfg.Region)
	if region == "" {
		region = "us-east-1"
	}

	prefix := strings.Trim(strings.TrimSpace(cfg.Prefix), "/")
	if prefix != "" {
		if err := ValidateKey(prefix); err != nil {
			return nil, fmt.Errorf("s3 storage: invalid S3_PREFIX: %w", err)
		}
	}

	rawEndpoint := strings.TrimSpace(cfg.Endpoint)
	if rawEndpoint == "" {
		rawEndpoint = fmt.Sprintf("https://s3.%s.amazonaws.com", region)
	}
	u, err := url.Parse(rawEndpoint)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("s3 storage: invalid S3_ENDPOINT (must be http:// or https:// URL)")
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("s3 storage: S3_ENDPOINT must not embed credentials, query, or fragment")
	}

	client := cfg.HTTPClient
	noRedirect := func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}
	if client == nil {
		transport := &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			DialContext:           (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			MaxIdleConns:          64,
			MaxIdleConnsPerHost:   32,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: 30 * time.Second,
			ExpectContinueTimeout: 2 * time.Second,
		}
		client = &http.Client{
			Transport:     transport,
			Timeout:       120 * time.Second,
			CheckRedirect: noRedirect,
		}
	} else {
		copied := *client
		copied.CheckRedirect = noRedirect
		client = &copied
	}

	nowFn := cfg.NowFunc
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	scheme := strings.ToLower(u.Scheme)
	normHost := normalizeS3EndpointHost(scheme, u.Host)

	return &S3Store{
		scheme:    scheme,
		host:      normHost,
		basePath:  strings.TrimRight(u.Path, "/"),
		bucket:    bucket,
		prefix:    prefix,
		pathStyle: cfg.PathStyle,
		tempDir:   strings.TrimSpace(cfg.TempDir),
		creds: s3Credentials{
			AccessKeyID:     ak,
			SecretAccessKey: sk,
			SessionToken:    strings.TrimSpace(cfg.SessionToken),
			Region:          region,
		},
		client: client,
		nowFn:  nowFn,
	}, nil
}

func normalizeS3EndpointHost(scheme, rawHost string) string {
	h, port, err := net.SplitHostPort(rawHost)
	if err != nil {
		return rawHost
	}
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		if strings.Contains(h, ":") {
			return "[" + h + "]"
		}
		return h
	}
	return rawHost
}

func (s *S3Store) sanitizeErr(err error) error {
	if err == nil {
		return nil
	}
	clean := redactSecrets(err.Error(), s.creds.AccessKeyID, s.creds.SecretAccessKey, s.creds.SessionToken)
	return errors.New(clean)
}

func (s *S3Store) createTempFile(pattern string) (*os.File, error) {
	if s.tempDir != "" {
		if err := os.MkdirAll(s.tempDir, 0o700); err != nil {
			return nil, err
		}
	}
	return os.CreateTemp(s.tempDir, pattern)
}

func (s *S3Store) objectTarget(key string) (objectPath string, hostHeader string) {
	fullKey := key
	if s.prefix != "" {
		fullKey = s.prefix + "/" + key
	}
	if s.pathStyle {
		return s.basePath + "/" + s.bucket + "/" + fullKey, s.host
	}
	vhHost := s.bucket + "." + s.host
	return s.basePath + "/" + fullKey, vhHost
}

func (s *S3Store) newSignedRequest(
	ctx context.Context,
	method, key string,
	body io.Reader,
	contentLen int64,
	payloadHash string,
	extraHeaders map[string]string,
) (*http.Request, error) {
	objPath, hostHeader := s.objectTarget(key)
	req, err := http.NewRequestWithContext(ctx, method, s.scheme+"://"+hostHeader, body)
	if err != nil {
		return nil, s.sanitizeErr(err)
	}
	req.URL.Path = objPath
	req.URL.RawPath = canonicalURIPath(objPath)
	req.Host = hostHeader
	if contentLen >= 0 {
		req.ContentLength = contentLen
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	signS3Request(req, s.creds, payloadHash, s.nowFn())
	return req, nil
}

func (s *S3Store) do(req *http.Request) (*http.Response, error) {
	resp, err := s.client.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, err
		}
		return nil, fmt.Errorf("s3 %s failed: %w", req.Method, s.sanitizeErr(err))
	}
	return resp, nil
}

func drainAndClose(rc io.ReadCloser) {
	if rc == nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(rc, 4096))
	_ = rc.Close()
}

// Put uploads data to key using a single signed PUT request.
func (s *S3Store) Put(ctx context.Context, key string, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := ValidateKey(key); err != nil {
		return err
	}
	req, err := s.newSignedRequest(
		ctx,
		http.MethodPut,
		key,
		bytes.NewReader(data),
		int64(len(data)),
		sha256HexBytes(data),
		map[string]string{"Content-Type": "application/octet-stream"},
	)
	if err != nil {
		return err
	}
	resp, err := s.do(req)
	if err != nil {
		return err
	}
	defer drainAndClose(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("s3 PUT returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// Stat executes a signed HEAD request to inspect object existence and size.
func (s *S3Store) Stat(ctx context.Context, key string) (ObjectStat, error) {
	if err := ctx.Err(); err != nil {
		return ObjectStat{}, err
	}
	if err := ValidateKey(key); err != nil {
		return ObjectStat{}, err
	}
	req, err := s.newSignedRequest(ctx, http.MethodHead, key, nil, 0, emptyPayloadSHA256, nil)
	if err != nil {
		return ObjectStat{}, err
	}
	resp, err := s.do(req)
	if err != nil {
		return ObjectStat{}, err
	}
	defer drainAndClose(resp.Body)
	if resp.StatusCode == http.StatusNotFound {
		return ObjectStat{}, ErrNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ObjectStat{}, fmt.Errorf("s3 HEAD returned HTTP %d", resp.StatusCode)
	}
	size := resp.ContentLength
	if size < 0 {
		if raw := strings.TrimSpace(resp.Header.Get("Content-Length")); raw != "" {
			if parsed, pErr := strconv.ParseInt(raw, 10, 64); pErr == nil {
				size = parsed
			}
		}
	}
	return ObjectStat{
		Size:        max(int64(0), size),
		ETag:        strings.TrimSpace(resp.Header.Get("ETag")),
		ContentType: strings.TrimSpace(resp.Header.Get("Content-Type")),
	}, nil
}

// Exists checks whether key exists in the bucket without downloading its body.
func (s *S3Store) Exists(ctx context.Context, key string) (bool, error) {
	_, err := s.Stat(ctx, key)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	return false, err
}

// Get downloads key into memory while enforcing maxBytes.
func (s *S3Store) Get(ctx context.Context, key string, maxBytes int64) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := ValidateKey(key); err != nil {
		return nil, err
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}
	req, err := s.newSignedRequest(ctx, http.MethodGet, key, nil, 0, emptyPayloadSHA256, nil)
	if err != nil {
		return nil, err
	}
	resp, err := s.do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		drainAndClose(resp.Body)
		return nil, ErrNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		drainAndClose(resp.Body)
		return nil, fmt.Errorf("s3 GET returned HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > maxBytes {
		drainAndClose(resp.Body)
		return nil, ErrByteBudget
	}
	data, err := io.ReadAll(io.LimitReader(&ctxReader{ctx: ctx, r: resp.Body}, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, ErrByteBudget
	}
	return data, nil
}

// Delete removes key idempotently (HTTP 404 is treated as success).
func (s *S3Store) Delete(ctx context.Context, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := ValidateKey(key); err != nil {
		return err
	}
	req, err := s.newSignedRequest(ctx, http.MethodDelete, key, nil, 0, emptyPayloadSHA256, nil)
	if err != nil {
		return err
	}
	resp, err := s.do(req)
	if err != nil {
		return err
	}
	defer drainAndClose(resp.Body)
	if resp.StatusCode == http.StatusNotFound || (resp.StatusCode >= 200 && resp.StatusCode < 300) {
		return nil
	}
	return fmt.Errorf("s3 DELETE returned HTTP %d", resp.StatusCode)
}
