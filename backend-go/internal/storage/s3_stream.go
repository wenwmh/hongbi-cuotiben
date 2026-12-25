package storage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
)

var (
	_ Store        = (*S3Store)(nil)
	_ StreamReader = (*S3Store)(nil)
)

// PutStream streams r to key while enforcing maxBytes and computing the exact SigV4 payload hash.
func (s *S3Store) PutStream(ctx context.Context, key string, r io.Reader, maxBytes int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := ValidateKey(key); err != nil {
		return err
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}

	hasher := sha256.New()
	cr := &ctxReader{ctx: ctx, r: r}

	var memBuf bytes.Buffer
	headLimit := min(maxBytes+1, int64(s3InMemoryPutThreshold+1))
	nHead, err := io.Copy(&memBuf, io.TeeReader(io.LimitReader(cr, headLimit), hasher))
	if err != nil {
		return err
	}
	if nHead > maxBytes {
		return ErrByteBudget
	}
	if nHead <= s3InMemoryPutThreshold {
		data := memBuf.Bytes()
		sum := hex.EncodeToString(hasher.Sum(nil))
		req, rErr := s.newSignedRequest(
			ctx, http.MethodPut, key, bytes.NewReader(data), int64(len(data)), sum,
			map[string]string{"Content-Type": "application/octet-stream"},
		)
		if rErr != nil {
			return rErr
		}
		resp, dErr := s.do(req)
		if dErr != nil {
			return dErr
		}
		defer drainAndClose(resp.Body)
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return fmt.Errorf("s3 PUT returned HTTP %d", resp.StatusCode)
		}
		return nil
	}

	tmp, err := s.createTempFile("hongbi-s3-put-*")
	if err != nil {
		return fmt.Errorf("s3 create temp buffer: %w", err)
	}
	tmpPath := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}()
	if _, err := tmp.Write(memBuf.Bytes()); err != nil {
		return err
	}
	memBuf.Reset()

	remLimit := (maxBytes + 1) - nHead
	nTail, err := io.Copy(tmp, io.TeeReader(io.LimitReader(cr, remLimit), hasher))
	if err != nil {
		return err
	}
	total := nHead + nTail
	if total > maxBytes {
		return ErrByteBudget
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return err
	}

	sum := hex.EncodeToString(hasher.Sum(nil))
	req, err := s.newSignedRequest(
		ctx, http.MethodPut, key, tmp, total, sum,
		map[string]string{"Content-Type": "application/octet-stream"},
	)
	if err != nil {
		return err
	}
	req.GetBody = func() (io.ReadCloser, error) {
		return os.Open(tmpPath)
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

// OpenRead opens key as a seekable stream enforcing maxBytes without loading 50 MiB PDFs into Go heap.
func (s *S3Store) OpenRead(ctx context.Context, key string, maxBytes int64) (io.ReadSeekCloser, int64, error) {
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if err := ValidateKey(key); err != nil {
		return nil, 0, err
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxBytes
	}

	req, err := s.newSignedRequest(ctx, http.MethodGet, key, nil, 0, emptyPayloadSHA256, nil)
	if err != nil {
		return nil, 0, err
	}
	resp, err := s.do(req)
	if err != nil {
		return nil, 0, err
	}
	if resp.StatusCode == http.StatusNotFound {
		drainAndClose(resp.Body)
		return nil, 0, ErrNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		drainAndClose(resp.Body)
		return nil, 0, fmt.Errorf("s3 GET returned HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > maxBytes {
		drainAndClose(resp.Body)
		return nil, 0, ErrByteBudget
	}

	if resp.ContentLength < 0 {
		defer resp.Body.Close()
		return s.openReadUnknownLength(ctx, resp.Body, maxBytes)
	}

	return &s3ReadSeekCloser{
		ctx:          ctx,
		store:        s,
		key:          key,
		etag:         strings.TrimSpace(resp.Header.Get("ETag")),
		size:         resp.ContentLength,
		maxBytes:     maxBytes,
		body:         resp.Body,
		streamOffset: 0,
	}, resp.ContentLength, nil
}

func (s *S3Store) openReadUnknownLength(ctx context.Context, body io.Reader, maxBytes int64) (io.ReadSeekCloser, int64, error) {
	cr := &ctxReader{ctx: ctx, r: body}
	headLimit := min(maxBytes+1, int64(s3InMemoryPutThreshold+1))
	var memBuf bytes.Buffer
	nHead, err := io.Copy(&memBuf, io.LimitReader(cr, headLimit))
	if err != nil {
		return nil, 0, err
	}
	if nHead > maxBytes {
		return nil, 0, ErrByteBudget
	}
	if nHead <= s3InMemoryPutThreshold {
		data := memBuf.Bytes()
		return &memReadSeekCloser{r: bytes.NewReader(data)}, int64(len(data)), nil
	}
	tmp, err := s.createTempFile("hongbi-s3-read-*")
	if err != nil {
		return nil, 0, err
	}
	tmpPath := tmp.Name()
	cleanupErr := func(e error) (io.ReadSeekCloser, int64, error) {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return nil, 0, e
	}
	if _, err := tmp.Write(memBuf.Bytes()); err != nil {
		return cleanupErr(err)
	}
	memBuf.Reset()
	nTail, err := io.Copy(tmp, io.LimitReader(cr, (maxBytes+1)-nHead))
	if err != nil {
		return cleanupErr(err)
	}
	total := nHead + nTail
	if total > maxBytes {
		return cleanupErr(ErrByteBudget)
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return cleanupErr(err)
	}
	return &tempFileReadSeekCloser{f: tmp, path: tmpPath}, total, nil
}

type tempFileReadSeekCloser struct {
	f      *os.File
	path   string
	closed bool
}

func (t *tempFileReadSeekCloser) Read(p []byte) (int, error) {
	if t.closed {
		return 0, os.ErrClosed
	}
	return t.f.Read(p)
}
func (t *tempFileReadSeekCloser) Seek(offset int64, whence int) (int64, error) {
	if t.closed {
		return 0, os.ErrClosed
	}
	return t.f.Seek(offset, whence)
}
func (t *tempFileReadSeekCloser) Close() error {
	if t.closed {
		return nil
	}
	t.closed = true
	err := t.f.Close()
	_ = os.Remove(t.path)
	return err
}

type memReadSeekCloser struct {
	r      *bytes.Reader
	closed bool
}

func (m *memReadSeekCloser) Read(p []byte) (int, error) {
	if m.closed {
		return 0, os.ErrClosed
	}
	return m.r.Read(p)
}
func (m *memReadSeekCloser) Seek(offset int64, whence int) (int64, error) {
	if m.closed {
		return 0, os.ErrClosed
	}
	return m.r.Seek(offset, whence)
}
func (m *memReadSeekCloser) Close() error { m.closed = true; return nil }

type s3ReadSeekCloser struct {
	ctx          context.Context
	store        *S3Store
	key          string
	etag         string
	size         int64
	maxBytes     int64
	head         []byte
	pos          int64
	streamOffset int64
	body         io.ReadCloser
	closed       bool
}

func (r *s3ReadSeekCloser) Read(p []byte) (int, error) {
	if r.closed {
		return 0, os.ErrClosed
	}
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	if r.pos >= r.size {
		return 0, io.EOF
	}
	if len(p) == 0 {
		return 0, nil
	}

	// Serve from cached prefix when rewound within head buffer (e.g. 512-byte MIME sniff + Seek(0,0)).
	if r.pos < int64(len(r.head)) {
		n := copy(p, r.head[r.pos:])
		r.pos += int64(n)
		return n, nil
	}

	if r.body == nil || r.pos != r.streamOffset {
		if err := r.reopenAt(r.pos); err != nil {
			return 0, err
		}
	}

	rem := r.size - r.pos
	if int64(len(p)) > rem {
		p = p[:rem]
	}
	n, err := r.body.Read(p)
	if n > 0 {
		if r.streamOffset == int64(len(r.head)) && len(r.head) < s3SeekBufferMax {
			capAdd := min(n, s3SeekBufferMax-len(r.head))
			r.head = append(r.head, p[:capAdd]...)
		}
		r.pos += int64(n)
		r.streamOffset += int64(n)
		if r.pos > r.maxBytes {
			return n, ErrByteBudget
		}
	}
	return n, err
}

func (r *s3ReadSeekCloser) reopenAt(offset int64) error {
	if r.body != nil {
		drainAndClose(r.body)
		r.body = nil
	}
	rangeHdr := fmt.Sprintf("bytes=%d-%d", offset, r.size-1)
	hdrs := map[string]string{"Range": rangeHdr}
	if r.etag != "" {
		hdrs["If-Match"] = r.etag
	}
	req, err := r.store.newSignedRequest(
		r.ctx, http.MethodGet, r.key, nil, 0, emptyPayloadSHA256, hdrs,
	)
	if err != nil {
		return err
	}
	resp, err := r.store.do(req)
	if err != nil {
		return err
	}
	if resp.StatusCode == http.StatusNotFound {
		drainAndClose(resp.Body)
		return ErrNotFound
	}
	if resp.StatusCode == http.StatusPreconditionFailed {
		drainAndClose(resp.Body)
		return errors.New("s3 object modified concurrently during ranged read (HTTP 412)")
	}
	if resp.StatusCode != http.StatusPartialContent && resp.StatusCode != http.StatusOK {
		drainAndClose(resp.Body)
		return fmt.Errorf("s3 ranged GET returned HTTP %d", resp.StatusCode)
	}
	if resp.StatusCode == http.StatusOK && offset > 0 {
		if _, err := io.CopyN(io.Discard, resp.Body, offset); err != nil {
			drainAndClose(resp.Body)
			return err
		}
	}
	r.body = resp.Body
	r.streamOffset = offset
	return nil
}

func (r *s3ReadSeekCloser) Seek(offset int64, whence int) (int64, error) {
	if r.closed {
		return 0, os.ErrClosed
	}
	var next int64
	switch whence {
	case io.SeekStart:
		next = offset
	case io.SeekCurrent:
		next = r.pos + offset
	case io.SeekEnd:
		next = r.size + offset
	default:
		return 0, errors.New("s3 stream: invalid seek whence")
	}
	if next < 0 {
		return 0, errors.New("s3 stream: negative seek position")
	}
	r.pos = next
	return r.pos, nil
}

func (r *s3ReadSeekCloser) Close() error {
	if r.closed {
		return nil
	}
	r.closed = true
	if r.body != nil {
		err := r.body.Close()
		r.body = nil
		return err
	}
	return nil
}
