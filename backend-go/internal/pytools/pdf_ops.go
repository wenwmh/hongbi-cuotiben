package pytools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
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
	if strings.TrimSpace(mimeType) == "" {
		mimeType = "application/pdf"
	}
	if annotations == nil {
		annotations = []PDFAnnotation{}
	}
	annJSON, err := json.Marshal(annotations)
	if err != nil {
		return nil, fmt.Errorf("marshal pdf annotations: %w", err)
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	if err := mw.WriteField("mime", mimeType); err != nil {
		return nil, err
	}
	if err := mw.WriteField("annotations", string(annJSON)); err != nil {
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
	return c.doMultipartPDF(ctx, "/pdf/annotate", mw.FormDataContentType(), body.Bytes())
}

// PDFMerge sends one or more PDF buffers via multipart POST /pdf/merge (<= 50 MiB each, <= 80 MiB total),
// returning the merged PDF bytes (<= 90 MiB response stream limit) with bounded 503 retries.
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

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for i, doc := range documents {
		pw, err := mw.CreatePart(textproto.MIMEHeader{
			"Content-Disposition": {fmt.Sprintf(`form-data; name="files"; filename="doc-%d.pdf"`, i+1)},
			"Content-Type":        {"application/pdf"},
		})
		if err != nil {
			return nil, err
		}
		if _, err := pw.Write(doc); err != nil {
			return nil, err
		}
	}
	if err := mw.Close(); err != nil {
		return nil, err
	}
	return c.doMultipartPDF(ctx, "/pdf/merge", mw.FormDataContentType(), body.Bytes())
}

func (c *Client) doMultipartPDF(ctx context.Context, path, contentType string, raw []byte) ([]byte, error) {
	maxResp := int64(MaxPDFResponseBytes)
	if c.maxRespBytes > maxResp {
		maxResp = c.maxRespBytes
	}
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", contentType)
		req.Header.Set("Accept", "application/pdf")

		resp, err := c.httpClient.Do(req)
		if err != nil {
			return nil, fmt.Errorf("py-tools %s: %w", path, err)
		}
		if resp.StatusCode == http.StatusServiceUnavailable && attempt < len(retry503Delays) {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			t := time.NewTimer(retry503Delays[attempt])
			select {
			case <-ctx.Done():
				t.Stop()
				return nil, ctx.Err()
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
			return nil, fmt.Errorf("read py-tools %s response: %w", path, readErr)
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
			return nil, fmt.Errorf("decode py-tools %s base64 pdf: %w", path, err)
		}
		return decoded, nil
	}
}
