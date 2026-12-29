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
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

const (
	ErrCodeUnsupportedDiagramFallback = "UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE"
	ErrCodeDegenerateGeometry         = "DEGENERATE_GEOMETRY"
	maxStructuredErrBytes             = 4096
	maxScanInputBytes                 = 15_000_000
	maxDocumentBytes                  = 50 * 1024 * 1024
)

var (
	errorCodeRe    = regexp.MustCompile(`^[A-Z0-9_]{1,64}$`)
	retry503Delays = []time.Duration{400 * time.Millisecond, 1000 * time.Millisecond, 2200 * time.Millisecond}
)

type APIError struct {
	Status    int
	Path      string
	Detail    string
	ErrorCode string
	Fallback  string
}

func (e *APIError) Error() string {
	switch {
	case e.ErrorCode != "" && e.Detail != "":
		return fmt.Sprintf("py-tools %s HTTP %d [%s]: %s", e.Path, e.Status, e.ErrorCode, e.Detail)
	case e.Detail != "":
		return fmt.Sprintf("py-tools %s HTTP %d: %s", e.Path, e.Status, e.Detail)
	case e.ErrorCode != "":
		return fmt.Sprintf("py-tools %s HTTP %d [%s]", e.Path, e.Status, e.ErrorCode)
	default:
		return fmt.Sprintf("py-tools %s HTTP %d", e.Path, e.Status)
	}
}

func IsUnsupportedDiagramFallback(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && apiErr.ErrorCode == ErrCodeUnsupportedDiagramFallback
}

func StatusCode(err error) int {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr.Status
	}
	return 0
}

type PDFInfoFileRequest struct {
	SourceKey string `json:"source_key"`
	Mime      string `json:"mime,omitempty"`
}
type PDFInfoFileResponse struct {
	Pages     int `json:"pages"`
	PageCount int `json:"page_count"`
}
type PDFRenderToDirRequest struct {
	SourceKey    string `json:"source_key"`
	OutputDir    string `json:"output_dir,omitempty"`
	OutputRelDir string `json:"output_rel_dir,omitempty"`
	Mime         string `json:"mime,omitempty"`
	StartPage    *int   `json:"start_page,omitempty"`
	EndPage      *int   `json:"end_page,omitempty"`
}
type RenderedPageMeta struct {
	Page           int        `json:"page"`
	WidthPx        int        `json:"width_px"`
	HeightPx       int        `json:"height_px"`
	RotationDeg    int        `json:"rotation_deg"`
	PDFMatrix      [6]float64 `json:"pdf_matrix"`
	FullRelPath    string     `json:"full_rel_path"`
	PreviewRelPath string     `json:"preview_rel_path"`
}
type PDFRenderToDirResponse struct {
	PageCount int                `json:"page_count"`
	Pages     []RenderedPageMeta `json:"pages"`
}

const (
	CropStem            = "stem"
	CropOption          = "option"
	CropRaw             = "raw"
	FigureCrop          = "figure_crop"
	AnswerSlice         = "answer_slice"
	CropAndZoom         = "crop_and_zoom"
	TranscodeForLaTeX   = "transcode_for_latex"
	MaxSliceRegions     = 12
	DefaultSliceRegions = 8
	MinZoom             = 1.0
	MaxZoom             = 3.0
	DefaultZoom         = 2.0
)

type AnswerSliceRegion struct {
	SourceKey  string     `json:"source_key"`
	SourceRoot string     `json:"source_root,omitempty"`
	BBox       [4]float64 `json:"bbox"`
	Kind       string     `json:"kind,omitempty"`
}
type CropSliceRequest struct {
	Operation       string              `json:"operation"`
	SourceKey       string              `json:"source_key,omitempty"`
	SourceRoot      string              `json:"source_root,omitempty"`
	OutputRelKey    string              `json:"output_rel_key"`
	BBox            *[4]float64         `json:"bbox,omitempty"`
	Mode            string              `json:"mode,omitempty"`
	PaddingRatio    *float64            `json:"padding_ratio,omitempty"`
	MinPadPx        *int                `json:"min_pad_px,omitempty"`
	CleanBackground *bool               `json:"clean_background,omitempty"`
	StripStrayEdges *bool               `json:"strip_stray_edges,omitempty"`
	MaxEdge         *int                `json:"max_edge,omitempty"`
	Regions         []AnswerSliceRegion `json:"regions,omitempty"`
	MaxWidth        *int                `json:"max_width,omitempty"`
	MaxRegions      *int                `json:"max_regions,omitempty"`
	Scale           *float64            `json:"scale,omitempty"`
	SVGText         *string             `json:"svg_text,omitempty"`
	OutputFormat    string              `json:"output_format,omitempty"`
	Quality         *int                `json:"quality,omitempty"`
}
type CropSliceResponse struct {
	Operation         string  `json:"operation"`
	OutputRelPath     string  `json:"output_rel_path"`
	Width             int     `json:"width"`
	Height            int     `json:"height"`
	Mime              string  `json:"mime"`
	Bytes             int64   `json:"bytes"`
	TrimmedEdges      bool    `json:"trimmed_edges,omitempty"`
	CleanedBackground bool    `json:"cleaned_background,omitempty"`
	Coverage          [][]int `json:"coverage,omitempty"`
	RegionCount       int     `json:"region_count,omitempty"`
	ScaleApplied      float64 `json:"scale_applied,omitempty"`
}
type DetectCornersResponse struct {
	Corners   [4][2]float64 `json:"corners"`
	Confident bool          `json:"confident"`
	Width     int           `json:"width"`
	Height    int           `json:"height"`
}
type ScanDocumentRequest struct {
	ImageData   []byte
	Mode        string
	Corners     *[4][2]float64
	RotationDeg int
	Deskew      bool
}
type ScanDocumentResponse struct {
	Data        string        `json:"data"`
	Width       int           `json:"width"`
	Height      int           `json:"height"`
	AppliedWarp bool          `json:"applied_warp"`
	Confident   bool          `json:"confident"`
	Corners     [4][2]float64 `json:"corners"`
}
type CleanIllustrationCropResponse struct {
	Data              string `json:"data"`
	Width             int    `json:"width"`
	Height            int    `json:"height"`
	TrimmedEdges      bool   `json:"trimmed_edges"`
	CleanedBackground bool   `json:"cleaned_background"`
}
type DiagramRenderResponse struct {
	SVG    string `json:"svg"`
	TikZ   string `json:"tikz"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}
type RenderedPageBase64 struct {
	Page     int        `json:"page"`
	Width    int        `json:"width"`
	Height   int        `json:"height"`
	Rotation int        `json:"rotation"`
	Matrix   [6]float64 `json:"matrix"`
	Full     string     `json:"full"`
	Preview  string     `json:"preview"`
}

func (c *Client) PDFInfoFile(ctx context.Context, req PDFInfoFileRequest) (*PDFInfoFileResponse, error) {
	var out PDFInfoFileResponse
	return &out, c.postJSONWithRetry(ctx, "/v2/pdf/info-file", req, &out)
}
func (c *Client) PDFRenderToDir(ctx context.Context, req PDFRenderToDirRequest) (*PDFRenderToDirResponse, error) {
	var out PDFRenderToDirResponse
	return &out, c.postJSONWithRetry(ctx, "/v2/pdf/render-to-dir", req, &out)
}
func (c *Client) ImageCropSlice(ctx context.Context, req CropSliceRequest) (*CropSliceResponse, error) {
	if req.Operation == "" {
		req.Operation = FigureCrop
	}
	var out CropSliceResponse
	const path = "/v2/image/crop-slice"
	if err := req.validate(); err != nil {
		return nil, &APIError{Path: path, Status: 422, Detail: err.Error()}
	}
	if err := c.postJSONWithRetry(ctx, path, req, &out); err != nil {
		return nil, fmt.Errorf("%s: %w", CropErrorMessage(err), err)
	}
	if out.Operation != req.Operation || out.OutputRelPath != req.OutputRelKey || out.Width <= 0 || out.Height <= 0 || out.Bytes <= 0 ||
		(out.Mime != "image/jpeg" && out.Mime != "image/png" && out.Mime != "image/webp") {
		return nil, errors.New("裁图服务返回的操作、文件路径或图像信息无效")
	}
	return &out, nil
}
func (c *Client) DetectDocumentCorners(ctx context.Context, imageData []byte) (*DetectCornersResponse, error) {
	if len(imageData) == 0 || len(imageData) > maxScanInputBytes {
		return nil, errors.New("scan image is empty or exceeds 15MB limit")
	}
	var out DetectCornersResponse
	return &out, c.postJSONWithRetry(ctx, "/image/detect-corners", map[string]any{"data": base64.StdEncoding.EncodeToString(imageData)}, &out)
}
func (c *Client) ScanDocumentImage(ctx context.Context, req ScanDocumentRequest) (*ScanDocumentResponse, error) {
	if len(req.ImageData) == 0 || len(req.ImageData) > maxScanInputBytes {
		return nil, errors.New("scan image is empty or exceeds 15MB limit")
	}
	mode := req.Mode
	if mode == "" {
		mode = "shadow_clean"
	}
	body := map[string]any{"data": base64.StdEncoding.EncodeToString(req.ImageData), "mode": mode, "rotation_deg": req.RotationDeg, "deskew": req.Deskew}
	if req.Corners != nil {
		body["corners"] = req.Corners
	}
	var out ScanDocumentResponse
	return &out, c.postJSONWithRetry(ctx, "/image/scan", body, &out)
}
func (c *Client) CleanIllustrationCrop(ctx context.Context, imageData []byte, mode string, stripStrayEdges bool) (*CleanIllustrationCropResponse, error) {
	if len(imageData) == 0 || len(imageData) > maxScanInputBytes {
		return nil, errors.New("illustration crop is empty or exceeds 15MB limit")
	}
	if mode == "" {
		mode = "default"
	}
	var out CleanIllustrationCropResponse
	body := map[string]any{"data": base64.StdEncoding.EncodeToString(imageData), "mode": mode, "strip_stray_edges": stripStrayEdges}
	return &out, c.postJSONWithRetry(ctx, "/image/clean-illustration-crop", body, &out)
}
func (c *Client) RenderDiagram(ctx context.Context, spec map[string]any, width, height *int) (*DiagramRenderResponse, error) {
	body := map[string]any{"spec": spec}
	if width != nil {
		body["width"] = *width
	}
	if height != nil {
		body["height"] = *height
	}
	var out DiagramRenderResponse
	return &out, c.postJSONWithRetry(ctx, "/diagram/render", body, &out)
}
func (c *Client) PDFPageCountMultipart(ctx context.Context, data []byte, mimeType string) (int, error) {
	if len(data) == 0 || len(data) > maxDocumentBytes {
		return 0, errors.New("document is empty or exceeds 50MB limit")
	}
	var out struct {
		PageCount int `json:"page_count"`
	}
	return out.PageCount, c.postMultipartJSON(ctx, "/pdf/info", map[string]string{"mime": mimeType}, "file", "document", mimeType, data, &out)
}
func (c *Client) PDFRenderSinglePageMultipart(ctx context.Context, data []byte, mimeType string, page int) (*RenderedPageBase64, error) {
	if len(data) == 0 || len(data) > maxDocumentBytes {
		return nil, errors.New("document is empty or exceeds 50MB limit")
	}
	target := page
	if mimeType != "application/pdf" {
		target = 1
	}
	var out struct {
		Pages []RenderedPageBase64 `json:"pages"`
	}
	fields := map[string]string{"mime": mimeType, "start_page": strconv.Itoa(target), "end_page": strconv.Itoa(target)}
	if err := c.postMultipartJSON(ctx, "/pdf/render", fields, "file", "document", mimeType, data, &out); err != nil {
		return nil, err
	}
	for i := range out.Pages {
		if out.Pages[i].Page == target {
			return &out.Pages[i], nil
		}
	}
	if len(out.Pages) == 0 {
		return nil, errors.New("py-tools /pdf/render returned no pages")
	}
	return &out.Pages[0], nil
}

func (c *Client) postJSONWithRetry(ctx context.Context, path string, in, out any) error {
	payload, err := json.Marshal(in)
	if err != nil {
		return fmt.Errorf("marshal py-tools request: %w", err)
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return c.doWithRetry(ctx, path, "application/json", payload, out)
}

func (c *Client) postMultipartJSON(ctx context.Context, path string, fields map[string]string, fileField, fileName, fileMime string, fileBytes []byte, out any) error {
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			return err
		}
	}
	pw, err := mw.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {fmt.Sprintf(`form-data; name="%s"; filename="%s"`, fileField, fileName)},
		"Content-Type":        {fileMime},
	})
	if err != nil {
		return err
	}
	if _, err := pw.Write(fileBytes); err != nil {
		return err
	}
	if err := mw.Close(); err != nil {
		return err
	}
	return c.doWithRetry(ctx, path, mw.FormDataContentType(), body.Bytes(), out)
}

func (c *Client) doWithRetry(ctx context.Context, path, contentType string, raw []byte, out any) error {
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bytes.NewReader(raw))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", contentType)
		req.Header.Set("Accept", "application/json")
		resp, err := c.httpClient.Do(req)
		if err != nil {
			return fmt.Errorf("py-tools %s: %w", path, err)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			apiErr := parseStructuredAPIError(path, resp.StatusCode, resp.Body)
			_ = resp.Body.Close()
			// A busy sandbox has already waited for the heavy-compute queue.
			if path == "/v2/diagram/render-code" && apiErr.ErrorCode == ErrCodeSandboxBusy {
				return apiErr
			}
			if resp.StatusCode != http.StatusServiceUnavailable || attempt >= len(retry503Delays) {
				return apiErr
			}
			t := time.NewTimer(retry503Delays[attempt])
			select {
			case <-ctx.Done():
				t.Stop()
				return ctx.Err()
			case <-t.C:
				continue
			}
		}
		respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, c.maxRespBytes+1))
		_ = resp.Body.Close()
		if readErr != nil {
			return fmt.Errorf("read py-tools %s response: %w", path, readErr)
		}
		if int64(len(respBytes)) > c.maxRespBytes {
			return fmt.Errorf("py-tools %s response exceeds %d bytes", path, c.maxRespBytes)
		}
		if out != nil {
			if err := json.Unmarshal(respBytes, out); err != nil {
				return fmt.Errorf("decode py-tools %s response: %w", path, err)
			}
		}
		return nil
	}
}

func parseStructuredAPIError(path string, status int, r io.Reader) *APIError {
	apiErr := &APIError{Status: status, Path: path}
	raw, err := io.ReadAll(io.LimitReader(r, maxStructuredErrBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxStructuredErrBytes {
		return apiErr
	}
	var parsed struct {
		Detail    json.RawMessage `json:"detail"`
		ErrorCode *string         `json:"error_code"`
		Fallback  *string         `json:"fallback"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return apiErr
	}
	if parsed.ErrorCode != nil && errorCodeRe.MatchString(strings.TrimSpace(*parsed.ErrorCode)) {
		apiErr.ErrorCode = strings.TrimSpace(*parsed.ErrorCode)
	}
	if parsed.Fallback != nil && len(strings.TrimSpace(*parsed.Fallback)) <= 64 {
		apiErr.Fallback = strings.TrimSpace(*parsed.Fallback)
	}
	if len(parsed.Detail) > 0 && string(parsed.Detail) != "null" {
		var detailStr string
		if err := json.Unmarshal(parsed.Detail, &detailStr); err == nil {
			apiErr.Detail = sanitizeDetailString(detailStr)
		} else {
			var detailArr []struct {
				Msg string `json:"msg"`
			}
			if err := json.Unmarshal(parsed.Detail, &detailArr); err == nil && len(detailArr) > 0 {
				apiErr.Detail = sanitizeDetailString(detailArr[0].Msg)
			}
		}
	}
	return apiErr
}

func sanitizeDetailString(raw string) string {
	var b strings.Builder
	units := 0
	for _, ch := range strings.TrimSpace(raw) {
		if ch <= 0x1f || (ch >= 0x7f && ch <= 0x9f) || ch == 0x2028 || ch == 0x2029 {
			continue
		}
		rl := max(1, utf16.RuneLen(ch))
		if units+rl > maxErrorDetailUTF16 {
			break
		}
		b.WriteRune(ch)
		units += rl
	}
	return strings.TrimSpace(b.String())
}
