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
	pdfClientTimeout       = 90 * time.Second
	pdfSemaphoreWait       = 20 * time.Second
	defaultPDFMaxConc      = 4
	maxPDFInputBytes       = 50 * 1024 * 1024
	maxPDFResponseBytes    = 90 * 1024 * 1024
	maxPyErrBodyBytes      = 1024
	maxPyErrUTF16          = 200
	pdfSingleflightTimeout = 2 * time.Minute
)

var pyRetry503Delays = []time.Duration{400 * time.Millisecond, 1000 * time.Millisecond, 2200 * time.Millisecond}

type pdfAnnotationMark struct {
	Page    int      `json:"page"`
	AnchorY *float64 `json:"anchorY,omitempty"`
	Text    string   `json:"text"`
}

type multipartFieldPart struct {
	name  string
	value string
}

type multipartFilePart struct {
	field    string
	filename string
	mimeType string
	data     []byte
}

// pdfClient connects directly to services/py-tools over Unix Domain Socket or TCP
// for /pdf/info, /pdf/annotate, and /pdf/merge without touching internal/pytools,
// bounding concurrent renders via semaphore and streaming multipart bodies zero-copy.
type pdfClient struct {
	baseURL    string
	httpClient *http.Client
	sem        chan struct{}
}

func newPDFClient(rawURL, rawUDS string, maxConc int) (*pdfClient, error) {
	if maxConc <= 0 {
		maxConc = defaultPDFMaxConc
	}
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
		sem:     make(chan struct{}, maxConc),
		httpClient: &http.Client{
			Transport: transport,
			Timeout:   pdfClientTimeout,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func (c *pdfClient) acquire(ctx context.Context) (func(), error) {
	select {
	case c.sem <- struct{}{}:
		return func() { <-c.sem }, nil
	default:
	}
	timer := time.NewTimer(pdfSemaphoreWait)
	defer timer.Stop()
	select {
	case c.sem <- struct{}{}:
		return func() { <-c.sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		return nil, errServiceUnavailable("当前导出任务较多，请稍后重试")
	}
}

func (c *pdfClient) pageCount(ctx context.Context, input []byte, mimeType string) (int, error) {
	if len(input) > maxPDFInputBytes {
		return 0, errors.New("pdf input exceeds 50 MB limit")
	}
	raw, _, err := c.postMultipartWithRetry(
		ctx, "/pdf/info", "application/json",
		[]multipartFieldPart{{name: "mime", value: mimeType}},
		[]multipartFilePart{{field: "file", filename: "document", mimeType: mimeType, data: input}},
	)
	if err != nil {
		return 0, err
	}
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
	fields := []multipartFieldPart{
		{name: "mime", value: mimeType},
		{name: "annotations", value: string(marksJSON)},
	}
	if header != "" {
		fields = append(fields, multipartFieldPart{name: "header", value: header})
	}
	raw, ct, err := c.postMultipartWithRetry(
		ctx, "/pdf/annotate", "application/pdf", fields,
		[]multipartFilePart{{field: "file", filename: "document", mimeType: mimeType, data: input}},
	)
	if err != nil {
		return nil, err
	}
	return decodePDFResponse(raw, ct)
}

func (c *pdfClient) merge(ctx context.Context, docs [][]byte) ([]byte, error) {
	var sum int64
	files := make([]multipartFilePart, len(docs))
	for i, d := range docs {
		sum += int64(len(d))
		files[i] = multipartFilePart{
			field: "files", filename: fmt.Sprintf("doc-%d.pdf", i+1), mimeType: "application/pdf", data: d,
		}
	}
	if sum > maxPDFResponseBytes {
		return nil, errConflict("批注 PDF 超出大小限制")
	}
	raw, ct, err := c.postMultipartWithRetry(ctx, "/pdf/merge", "application/pdf", nil, files)
	if err != nil {
		return nil, err
	}
	return decodePDFResponse(raw, ct)
}

// buildZeroCopyMultipart frames multipart fields and file headers without copying large file slices.
func buildZeroCopyMultipart(fields []multipartFieldPart, files []multipartFilePart) (string, int64, func() io.ReadCloser, error) {
	var probe bytes.Buffer
	mw := multipart.NewWriter(&probe)
	boundary := mw.Boundary()
	formCT := mw.FormDataContentType()

	for _, f := range fields {
		if err := mw.WriteField(f.name, f.value); err != nil {
			return "", 0, nil, err
		}
	}
	prefixBytes := append([]byte(nil), probe.Bytes()...)

	fileHeaders := make([][]byte, len(files))
	for i, fp := range files {
		var hb bytes.Buffer
		if i > 0 || len(prefixBytes) > 0 {
			hb.WriteString("\r\n")
		}
		fmt.Fprintf(&hb, "--%s\r\n", boundary)
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, fp.field, fp.filename))
		h.Set("Content-Type", fp.mimeType)
		for k, vals := range h {
			for _, v := range vals {
				fmt.Fprintf(&hb, "%s: %s\r\n", k, v)
			}
		}
		hb.WriteString("\r\n")
		fileHeaders[i] = hb.Bytes()
	}
	if len(prefixBytes) > 0 && len(fileHeaders) > 0 {
		// mw.WriteField leaves probe without trailing boundary but with trailing \r\n already written!
		fileHeaders[0] = bytes.TrimPrefix(fileHeaders[0], []byte("\r\n"))
	}
	closingBytes := []byte(fmt.Sprintf("\r\n--%s--\r\n", boundary))
	if len(files) == 0 {
		_ = mw.Close()
		all := append([]byte(nil), probe.Bytes()...)
		return formCT, int64(len(all)), func() io.ReadCloser {
			return io.NopCloser(bytes.NewReader(all))
		}, nil
	}

	totalLen := int64(len(prefixBytes) + len(closingBytes))
	for i, fp := range files {
		totalLen += int64(len(fileHeaders[i]) + len(fp.data))
	}
	openReader := func() io.ReadCloser {
		readers := make([]io.Reader, 0, 2+2*len(files))
		if len(prefixBytes) > 0 {
			readers = append(readers, bytes.NewReader(prefixBytes))
		}
		for i, fp := range files {
			readers = append(readers, bytes.NewReader(fileHeaders[i]), bytes.NewReader(fp.data))
		}
		readers = append(readers, bytes.NewReader(closingBytes))
		return io.NopCloser(io.MultiReader(readers...))
	}
	return formCT, totalLen, openReader, nil
}

func (c *pdfClient) postMultipartWithRetry(
	ctx context.Context,
	path, accept string,
	fields []multipartFieldPart,
	files []multipartFilePart,
) ([]byte, string, error) {
	rel, err := c.acquire(ctx)
	if err != nil {
		return nil, "", err
	}
	defer rel()

	formCT, totalLen, openBody, err := buildZeroCopyMultipart(fields, files)
	if err != nil {
		return nil, "", err
	}

	for attempt := 0; ; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, openBody())
		if err != nil {
			return nil, "", err
		}
		req.ContentLength = totalLen
		req.GetBody = func() (io.ReadCloser, error) { return openBody(), nil }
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
