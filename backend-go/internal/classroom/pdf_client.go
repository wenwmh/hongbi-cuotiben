package classroom

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"strings"
	"time"
	"unicode/utf16"
)

const (
	pdfClientTimeout    = 90 * time.Second
	maxPDFInputBytes    = 50 * 1024 * 1024
	maxPDFResponseBytes = 90 * 1024 * 1024
	maxPyErrBodyBytes   = 1024
	maxPyErrUTF16       = 200
)

var pyRetry503Delays = []time.Duration{400 * time.Millisecond, 1000 * time.Millisecond, 2200 * time.Millisecond}

type pdfAnnotationMark struct {
	Page    int      `json:"page"`
	AnchorY *float64 `json:"anchorY,omitempty"`
	Text    string   `json:"text"`
}

// pdfClient connects directly to services/py-tools over Unix Domain Socket or TCP
// for /pdf/info, /pdf/annotate, and /pdf/merge without touching internal/pytools.
type pdfClient struct {
	baseURL    string
	httpClient *http.Client
}

func newPDFClient(rawURL, rawUDS string) (*pdfClient, error) {
	transport := &http.Transport{
		MaxIdleConns:          8,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: pdfClientTimeout,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
	}
	uds := strings.TrimSpace(rawUDS)
	baseURL := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	if uds == "" && strings.HasPrefix(baseURL, "unix://") {
		uds = baseURL
		baseURL = ""
	}
	if uds != "" {
		sockPath := strings.TrimPrefix(uds, "unix://")
		if sockPath == "" {
			return nil, errors.New("empty PY_TOOLS_UDS path")
		}
		dialer := &net.Dialer{Timeout: 5 * time.Second}
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", sockPath)
		}
		baseURL = "http://py-tools"
	} else {
		if baseURL == "" {
			baseURL = "http://py-tools:8010"
		}
		if !strings.HasPrefix(baseURL, "http://") && !strings.HasPrefix(baseURL, "https://") {
			return nil, fmt.Errorf("invalid PY_TOOLS_URL %q", baseURL)
		}
	}
	return &pdfClient{
		baseURL: baseURL,
		httpClient: &http.Client{
			Transport: transport,
			Timeout:   pdfClientTimeout,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func (c *pdfClient) pageCount(ctx context.Context, input []byte, mimeType string) (int, error) {
	if len(input) > maxPDFInputBytes {
		return 0, errors.New("pdf input exceeds 50 MB limit")
	}
	raw, ct, err := c.postMultipartWithRetry(ctx, "/pdf/info", "application/json", func(mw *multipart.Writer) error {
		if err := mw.WriteField("mime", mimeType); err != nil {
			return err
		}
		return writeMultipartFile(mw, "file", "document", mimeType, input)
	})
	if err != nil {
		return 0, err
	}
	_ = ct
	var out struct {
		PageCount int `json:"page_count"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.PageCount < 1 {
		return 0, fmt.Errorf("decode /pdf/info response: %w", err)
	}
	return out.PageCount, nil
}

func (c *pdfClient) annotate(ctx context.Context, input []byte, mimeType string, marks []pdfAnnotationMark, header string) ([]byte, error) {
	if len(input) > maxPDFInputBytes {
		return nil, errors.New("pdf input exceeds 50 MB limit")
	}
	if marks == nil {
		marks = []pdfAnnotationMark{}
	}
	marksJSON, err := json.Marshal(marks)
	if err != nil {
		return nil, err
	}
	raw, ct, err := c.postMultipartWithRetry(ctx, "/pdf/annotate", "application/pdf", func(mw *multipart.Writer) error {
		if err := mw.WriteField("mime", mimeType); err != nil {
			return err
		}
		if err := mw.WriteField("annotations", string(marksJSON)); err != nil {
			return err
		}
		if header != "" {
			if err := mw.WriteField("header", header); err != nil {
				return err
			}
		}
		return writeMultipartFile(mw, "file", "document", mimeType, input)
	})
	if err != nil {
		return nil, err
	}
	return decodePDFResponse(raw, ct)
}

func (c *pdfClient) merge(ctx context.Context, docs [][]byte) ([]byte, error) {
	var sum int64
	for _, d := range docs {
		sum += int64(len(d))
	}
	if sum > maxPDFResponseBytes {
		return nil, errConflict("批注 PDF 超出大小限制")
	}
	raw, ct, err := c.postMultipartWithRetry(ctx, "/pdf/merge", "application/pdf", func(mw *multipart.Writer) error {
		for i, doc := range docs {
			if err := writeMultipartFile(mw, "files", fmt.Sprintf("doc-%d.pdf", i+1), "application/pdf", doc); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return decodePDFResponse(raw, ct)
}

func (c *pdfClient) postMultipartWithRetry(
	ctx context.Context,
	path, accept string,
	build func(*multipart.Writer) error,
) ([]byte, string, error) {
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if err := build(mw); err != nil {
		return nil, "", err
	}
	if err := mw.Close(); err != nil {
		return nil, "", err
	}
	payload := buf.Bytes()
	formCT := mw.FormDataContentType()

	for attempt := 0; ; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bytes.NewReader(payload))
		if err != nil {
			return nil, "", err
		}
		req.Header.Set("Content-Type", formCT)
		req.Header.Set("Accept", accept)

		resp, err := c.httpClient.Do(req)
		if err != nil {
			return nil, "", fmt.Errorf("py-tools %s: %w", path, err)
		}
		if resp.StatusCode == http.StatusServiceUnavailable && attempt < len(pyRetry503Delays) {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			select {
			case <-ctx.Done():
				return nil, "", ctx.Err()
			case <-time.After(pyRetry503Delays[attempt]):
				continue
			}
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			detail := sanitizePyError(resp.Body)
			_ = resp.Body.Close()
			if detail != "" {
				return nil, "", fmt.Errorf("py-tools %s HTTP %d: %s", path, resp.StatusCode, detail)
			}
			return nil, "", fmt.Errorf("py-tools %s HTTP %d", path, resp.StatusCode)
		}
		body, rErr := io.ReadAll(io.LimitReader(resp.Body, maxPDFResponseBytes+1))
		respCT := resp.Header.Get("Content-Type")
		_ = resp.Body.Close()
		if rErr != nil {
			return nil, "", rErr
		}
		if int64(len(body)) > maxPDFResponseBytes {
			return nil, "", errConflict("批注 PDF 超出大小限制")
		}
		return body, respCT, nil
	}
}

func writeMultipartFile(mw *multipart.Writer, field, filename, mimeType string, data []byte) error {
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, field, filename))
	h.Set("Content-Type", mimeType)
	pw, err := mw.CreatePart(h)
	if err != nil {
		return err
	}
	_, err = pw.Write(data)
	return err
}

func decodePDFResponse(raw []byte, ct string) ([]byte, error) {
	if strings.Contains(strings.ToLower(ct), "application/pdf") {
		return raw, nil
	}
	var env struct {
		PDF string `json:"pdf"`
	}
	if err := json.Unmarshal(raw, &env); err != nil || env.PDF == "" {
		return nil, errors.New("invalid py-tools PDF payload")
	}
	return base64.StdEncoding.DecodeString(env.PDF)
}

func sanitizePyError(r io.Reader) string {
	raw, err := io.ReadAll(io.LimitReader(r, maxPyErrBodyBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxPyErrBodyBytes {
		return ""
	}
	var parsed struct {
		Detail string `json:"detail"`
	}
	if json.Unmarshal(raw, &parsed) != nil || strings.TrimSpace(parsed.Detail) == "" {
		return ""
	}
	var b strings.Builder
	units := 0
	for _, ch := range strings.TrimSpace(parsed.Detail) {
		if ch <= 0x1f || (ch >= 0x7f && ch <= 0x9f) {
			continue
		}
		rl := max(1, utf16.RuneLen(ch))
		if units+rl > maxPyErrUTF16 {
			break
		}
		b.WriteRune(ch)
		units += rl
	}
	return strings.TrimSpace(b.String())
}
