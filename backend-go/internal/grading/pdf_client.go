package grading

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"os"
	"strings"
	"time"
)

const (
	pdfMaxSingleFileBytes int64 = 50 * 1024 * 1024
	pdfMaxResponseBytes   int64 = 90 * 1024 * 1024
	pdfClientTimeout            = 180 * time.Second
)

var pdfRetry503Delays = []time.Duration{
	400 * time.Millisecond,
	1000 * time.Millisecond,
	2200 * time.Millisecond,
}

// PDFAnnotation matches py-tools /pdf/annotate annotation JSON item.
type PDFAnnotation struct {
	Page    int      `json:"page"`
	AnchorY *float64 `json:"anchorY,omitempty"`
	Text    string   `json:"text"`
}

// PDFClient directly calls py-tools /pdf/annotate, /pdf/merge, and /pdf/info
// over Unix Domain Socket (PY_TOOLS_UDS) or TCP HTTP (PY_TOOLS_URL), zero-overlap with internal/pytools.
type PDFClient struct {
	baseURL    string
	httpClient *http.Client
}

// NewPDFClient constructs a PDFClient targeting udsPath (if non-empty) or baseURL.
func NewPDFClient(baseURL, udsPath string) (*PDFClient, error) {
	transport := &http.Transport{
		MaxIdleConns:          8,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: pdfClientTimeout,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
	}
	uds := strings.TrimSpace(udsPath)
	rawURL := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if uds == "" && strings.HasPrefix(rawURL, "unix://") {
		uds = rawURL
		rawURL = ""
	}
	if uds != "" {
		sockPath := strings.TrimPrefix(uds, "unix://")
		if sockPath == "" {
			return nil, errors.New("empty PY_TOOLS_UDS socket path")
		}
		dialer := &net.Dialer{Timeout: 5 * time.Second}
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", sockPath)
		}
		rawURL = "http://py-tools"
	} else {
		if rawURL == "" {
			rawURL = "http://py-tools:8010"
		}
		if !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://") {
			return nil, fmt.Errorf("invalid PY_TOOLS_URL %q", rawURL)
		}
	}
	return &PDFClient{
		baseURL: rawURL,
		httpClient: &http.Client{
			Transport: transport,
			Timeout:   pdfClientTimeout,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

// Annotate sends a single document + annotations via multipart POST /pdf/annotate and returns PDF bytes.
func (c *PDFClient) Annotate(
	ctx context.Context,
	input []byte,
	mimeType string,
	annotations []PDFAnnotation,
	header *string,
) ([]byte, error) {
	if c == nil {
		return nil, errors.New("pdf client not configured")
	}
	if len(input) == 0 || int64(len(input)) > pdfMaxSingleFileBytes {
		return nil, errBadRequest("源文档大小超出 50 MB 限制")
	}
	if annotations == nil {
		annotations = []PDFAnnotation{}
	}
	annRaw, err := json.Marshal(annotations)
	if err != nil {
		return nil, err
	}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	if err := mw.WriteField("mime", mimeType); err != nil {
		return nil, err
	}
	if err := mw.WriteField("annotations", string(annRaw)); err != nil {
		return nil, err
	}
	if header != nil {
		if err := mw.WriteField("header", *header); err != nil {
			return nil, err
		}
	}
	pw, err := mw.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="file"; filename="document"`},
		"Content-Type":        {mimeType},
	})
	if err != nil {
		return nil, err
	}
	if _, err := pw.Write(input); err != nil {
		return nil, err
	}
	if err := mw.Close(); err != nil {
		return nil, err
	}
	return c.postMultipartPDF(ctx, "/pdf/annotate", mw.FormDataContentType(), body.Bytes())
}

// Merge streams PDF documents via io.Pipe multipart POST /pdf/merge and returns merged PDF bytes.
func (c *PDFClient) Merge(ctx context.Context, docs [][]byte) ([]byte, error) {
	if c == nil {
		return nil, errors.New("pdf client not configured")
	}
	if len(docs) == 0 {
		return nil, errBadRequest("没有可合并的 PDF 文档")
	}
	var total int64
	for _, d := range docs {
		total += int64(len(d))
	}
	if total > pdfMaxResponseBytes {
		return nil, errConflict("批注 PDF 超出大小限制")
	}
	return c.doMultipartStreamWithRetry(ctx, "/pdf/merge", "application/pdf", pdfMaxResponseBytes, func() (io.ReadCloser, string) {
		pr, pw := io.Pipe()
		mw := multipart.NewWriter(pw)
		ct := mw.FormDataContentType()
		go func() {
			for i, d := range docs {
				part, err := mw.CreatePart(textproto.MIMEHeader{
					"Content-Disposition": {fmt.Sprintf(`form-data; name="files"; filename="doc-%d.pdf"`, i+1)},
					"Content-Type":        {"application/pdf"},
				})
				if err != nil {
					_ = pw.CloseWithError(err)
					return
				}
				if _, err := part.Write(d); err != nil {
					_ = pw.CloseWithError(err)
					return
				}
			}
			_ = pw.CloseWithError(mw.Close())
		}()
		return pr, ct
	})
}

// MergeFiles streams on-disk PDF files directly via io.Pipe multipart POST /pdf/merge without
// buffering all PDFs or the multipart envelope in RAM.
func (c *PDFClient) MergeFiles(ctx context.Context, paths []string) ([]byte, error) {
	if c == nil {
		return nil, errors.New("pdf client not configured")
	}
	if len(paths) == 0 {
		return nil, errBadRequest("没有可合并的 PDF 文档")
	}
	return c.doMultipartStreamWithRetry(ctx, "/pdf/merge", "application/pdf", pdfMaxResponseBytes, func() (io.ReadCloser, string) {
		pr, pw := io.Pipe()
		mw := multipart.NewWriter(pw)
		ct := mw.FormDataContentType()
		go func() {
			for i, p := range paths {
				f, err := os.Open(p)
				if err != nil {
					_ = pw.CloseWithError(err)
					return
				}
				part, err := mw.CreatePart(textproto.MIMEHeader{
					"Content-Disposition": {fmt.Sprintf(`form-data; name="files"; filename="doc-%d.pdf"`, i+1)},
					"Content-Type":        {"application/pdf"},
				})
				if err != nil {
					_ = f.Close()
					_ = pw.CloseWithError(err)
					return
				}
				_, cpErr := io.Copy(part, f)
				_ = f.Close()
				if cpErr != nil {
					_ = pw.CloseWithError(cpErr)
					return
				}
			}
			_ = pw.CloseWithError(mw.Close())
		}()
		return pr, ct
	})
}

// PageCount queries POST /pdf/info for page_count of a source PDF.
func (c *PDFClient) PageCount(ctx context.Context, input []byte, mimeType string) (int, error) {
	if c == nil {
		return 0, errors.New("pdf client not configured")
	}
	if len(input) == 0 || int64(len(input)) > pdfMaxSingleFileBytes {
		return 0, errBadRequest("源文档大小超出 50 MB 限制")
	}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	if err := mw.WriteField("mime", mimeType); err != nil {
		return 0, err
	}
	pw, err := mw.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="file"; filename="document"`},
		"Content-Type":        {mimeType},
	})
	if err != nil {
		return 0, err
	}
	if _, err := pw.Write(input); err != nil {
		return 0, err
	}
	if err := mw.Close(); err != nil {
		return 0, err
	}
	raw, err := c.doMultipartWithRetry(ctx, "/pdf/info", mw.FormDataContentType(), "application/json", body.Bytes(), 4*1024*1024)
	if err != nil {
		return 0, err
	}
	var out struct {
		PageCount int `json:"page_count"`
		Pages     int `json:"pages"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return 0, fmt.Errorf("decode /pdf/info: %w", err)
	}
	if out.PageCount > 0 {
		return out.PageCount, nil
	}
	return out.Pages, nil
}

func (c *PDFClient) postMultipartPDF(ctx context.Context, path, contentType string, payload []byte) ([]byte, error) {
	return c.doMultipartWithRetry(ctx, path, contentType, "application/pdf", payload, pdfMaxResponseBytes)
}

func (c *PDFClient) doMultipartWithRetry(
	ctx context.Context,
	path, contentType, accept string,
	payload []byte,
	maxResp int64,
) ([]byte, error) {
	return c.doMultipartStreamWithRetry(ctx, path, accept, maxResp, func() (io.ReadCloser, string) {
		return io.NopCloser(bytes.NewReader(payload)), contentType
	})
}

func (c *PDFClient) doMultipartStreamWithRetry(
	ctx context.Context,
	path, accept string,
	maxResp int64,
	bodyFn func() (io.ReadCloser, string),
) ([]byte, error) {
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		body, contentType := bodyFn()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, body)
		if err != nil {
			_ = body.Close()
			return nil, err
		}
		req.Header.Set("Content-Type", contentType)
		req.Header.Set("Accept", accept)
		resp, err := c.httpClient.Do(req)
		if err != nil {
			return nil, fmt.Errorf("py-tools %s: %w", path, err)
		}
		if resp.StatusCode == http.StatusServiceUnavailable && attempt < len(pdfRetry503Delays) {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			t := time.NewTimer(pdfRetry503Delays[attempt])
			select {
			case <-ctx.Done():
				t.Stop()
				return nil, ctx.Err()
			case <-t.C:
				continue
			}
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
			_ = resp.Body.Close()
			return nil, fmt.Errorf("py-tools %s HTTP %d: %s", path, resp.StatusCode, strings.TrimSpace(string(errBody)))
		}
		out, readErr := io.ReadAll(io.LimitReader(resp.Body, maxResp+1))
		_ = resp.Body.Close()
		if readErr != nil {
			return nil, fmt.Errorf("read py-tools %s: %w", path, readErr)
		}
		if int64(len(out)) > maxResp {
			return nil, errConflict("批注 PDF 超出大小限制")
		}
		return out, nil
	}
}
