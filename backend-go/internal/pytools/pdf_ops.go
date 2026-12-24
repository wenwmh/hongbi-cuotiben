package pytools

import (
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
)

const (
	// MaxPDFInputBytes matches packages/grading-core/src/py.ts DOCUMENT_BYTES (50 MiB).
	MaxPDFInputBytes = 50 * 1024 * 1024
	// MaxPDFMergeTotalBytes matches packages/grading-core/src/py.ts PDF_BYTES (80 MiB).
	MaxPDFMergeTotalBytes = 80 * 1024 * 1024
	// MaxPDFResponseBytes matches packages/grading-core/src/py.ts responseLimit (90 MiB).
	MaxPDFResponseBytes = 90 * 1024 * 1024
)

// PDFAnnotation describes one page annotation passed to py-tools POST /pdf/annotate.
type PDFAnnotation struct {
	Page    int         `json:"page"`
	BBox    *[4]float64 `json:"bbox,omitempty"`
	AnchorY *float64    `json:"anchorY,omitempty"`
	Text    string      `json:"text"`
}

// PDFAnnotate sends a single document (<= 50 MiB) and annotations JSON via multipart POST /pdf/annotate,
// returning the annotated PDF bytes (<= 90 MiB response stream limit) with bounded 503 retries.
func (c *Client) PDFAnnotate(
	ctx context.Context,
	input []byte,
	mimeType string,
	annotations []PDFAnnotation,
	header *string,
) ([]byte, error) {
	if len(input) == 0 || len(input) > MaxPDFInputBytes {
		return nil, errors.New("pdf annotate input is empty or exceeds 50MB limit")
	}
	mimeType = strings.TrimSpace(mimeType)
	if mimeType == "" {
		mimeType = "application/pdf"
	}
	if strings.ContainsAny(mimeType, "\r\n\x00") {
		return nil, errors.New("pdf annotate mimeType contains invalid header characters")
	}
	if annotations == nil {
		annotations = []PDFAnnotation{}
	}
	annJSON, err := json.Marshal(annotations)
	if err != nil {
		return nil, fmt.Errorf("marshal pdf annotations: %w", err)
	}

	buildBody := func() (string, io.Reader, error) {
		pr, pw := io.Pipe()
		mw := multipart.NewWriter(pw)
		ct := mw.FormDataContentType()
		go func() {
			if err := mw.WriteField("mime", mimeType); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			if err := mw.WriteField("annotations", string(annJSON)); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			if header != nil {
				if err := mw.WriteField("header", *header); err != nil {
					_ = pw.CloseWithError(err)
					return
				}
			}
			part, err := mw.CreatePart(textproto.MIMEHeader{
				"Content-Disposition": {`form-data; name="file"; filename="document"`},
				"Content-Type":        {mimeType},
			})
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			if _, err := part.Write(input); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			_ = pw.CloseWithError(mw.Close())
		}()
		return ct, pr, nil
	}
	return c.doMultipartPDF(ctx, "/pdf/annotate", buildBody)
}

// PDFMerge streams one or more PDF buffers via multipart POST /pdf/merge (<= 50 MiB each, <= 80 MiB total),
// using io.Pipe to avoid doubling memory consumption, returning merged PDF bytes (<= 90 MiB) with 503 retries.
func (c *Client) PDFMerge(ctx context.Context, documents [][]byte) ([]byte, error) {
	if len(documents) == 0 {
		return nil, errors.New("pdf merge requires at least one document")
	}
	var total int64
	for i, doc := range documents {
		if len(doc) == 0 {
			return nil, fmt.Errorf("pdf merge document %d is empty", i+1)
		}
		if len(doc) > MaxPDFInputBytes {
			return nil, fmt.Errorf("pdf merge document %d exceeds 50MB limit", i+1)
		}
		total += int64(len(doc))
		if total > MaxPDFMergeTotalBytes {
			return nil, errors.New("pdf merge byte budget exceeded (80MB)")
		}
	}

	buildBody := func() (string, io.Reader, error) {
		pr, pw := io.Pipe()
		mw := multipart.NewWriter(pw)
		ct := mw.FormDataContentType()
		go func() {
			for i, doc := range documents {
				part, err := mw.CreatePart(textproto.MIMEHeader{
					"Content-Disposition": {fmt.Sprintf(`form-data; name="files"; filename="doc-%d.pdf"`, i+1)},
					"Content-Type":        {"application/pdf"},
				})
				if err != nil {
					_ = pw.CloseWithError(err)
					return
				}
				if _, err := part.Write(doc); err != nil {
					_ = pw.CloseWithError(err)
					return
				}
			}
			_ = pw.CloseWithError(mw.Close())
		}()
		return ct, pr, nil
	}
	return c.doMultipartPDF(ctx, "/pdf/merge", buildBody)
}

// sanitizePDFTransportErr strips internal host/IP/port/UDS socket paths from transport errors
// while preserving context.DeadlineExceeded and context.Canceled for upstream 504/499 mapping.
func sanitizePDFTransportErr(path, stage string, ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) || (ctx != nil && errors.Is(ctx.Err(), context.Canceled)) {
		return fmt.Errorf("py-tools %s %s canceled: %w", path, stage, context.Canceled)
	}
	var netErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || (ctx != nil && errors.Is(ctx.Err(), context.DeadlineExceeded)) ||
		(errors.As(err, &netErr) && netErr.Timeout()) {
		return fmt.Errorf("py-tools %s %s timeout: %w", path, stage, context.DeadlineExceeded)
	}
	return fmt.Errorf("py-tools %s %s unavailable", path, stage)
}

func (c *Client) doMultipartPDF(
	ctx context.Context,
	path string,
	buildBody func() (contentType string, body io.Reader, err error),
) ([]byte, error) {
	maxResp := int64(MaxPDFResponseBytes)
	if c.maxRespBytes > maxResp {
		maxResp = c.maxRespBytes
	}
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, sanitizePDFTransportErr(path, "request", ctx, err)
		}
		contentType, bodyReader, err := buildBody()
		if err != nil {
			return nil, fmt.Errorf("build py-tools %s multipart body: %w", path, err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bodyReader)
		if err != nil {
			if rc, ok := bodyReader.(io.Closer); ok {
				_ = rc.Close()
			}
			return nil, fmt.Errorf("py-tools %s invalid request", path)
		}
		req.Header.Set("Content-Type", contentType)
		req.Header.Set("Accept", "application/pdf")

		resp, err := c.httpClient.Do(req)
		if err != nil {
			return nil, sanitizePDFTransportErr(path, "transport", ctx, err)
		}
		if resp.StatusCode == http.StatusServiceUnavailable && attempt < len(retry503Delays) {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			t := time.NewTimer(retry503Delays[attempt])
			select {
			case <-ctx.Done():
				t.Stop()
				return nil, sanitizePDFTransportErr(path, "retry", ctx, ctx.Err())
			case <-t.C:
				continue
			}
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			apiErr := parseStructuredAPIError(path, resp.StatusCode, resp.Body)
			_ = resp.Body.Close()
			return nil, apiErr
		}

		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		limit := maxResp
		if strings.Contains(ct, "application/pdf") {
			limit = MaxPDFMergeTotalBytes
			if c.maxRespBytes > limit && c.maxRespBytes <= MaxPDFResponseBytes {
				limit = c.maxRespBytes
			}
		}
		respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, limit+1))
		_ = resp.Body.Close()
		if readErr != nil {
			return nil, sanitizePDFTransportErr(path, "response read", ctx, readErr)
		}
		if int64(len(respBytes)) > limit {
			return nil, fmt.Errorf("py-tools %s response exceeds %d bytes", path, limit)
		}
		if strings.Contains(ct, "application/pdf") {
			return respBytes, nil
		}
		var wrapped struct {
			PDF string `json:"pdf"`
		}
		if err := json.Unmarshal(respBytes, &wrapped); err != nil || strings.TrimSpace(wrapped.PDF) == "" {
			return nil, fmt.Errorf("decode py-tools %s pdf response: invalid payload", path)
		}
		decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(wrapped.PDF))
		if err != nil || len(decoded) == 0 {
			return nil, fmt.Errorf("decode py-tools %s base64 pdf: invalid payload", path)
		}
		return decoded, nil
	}
}
