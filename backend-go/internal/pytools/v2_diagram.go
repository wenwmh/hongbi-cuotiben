package pytools

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
)

const (
	MaxDiagramCodeBytes     = 32768
	MaxDiagramSVGBytes      = 256000
	MaxDiagramPDFTitleLen   = 200
	MaxDiagramLabels        = 32
	MaxDiagramPanels        = 12
	MinDiagramZoom          = 1.0
	MaxDiagramZoom          = 4.0
	DefaultDiagramZoom      = 2.0
	MinDiagramTimeoutSec    = 0.5
	MaxDiagramTimeoutSec    = 10.0
	DefaultDiagramTimeout   = 4.0
	ErrCodeSandboxSecurity  = "SANDBOX_SECURITY_ERROR"
	ErrCodeSVGSanitize      = "SVG_SANITIZE_ERROR"
	ErrCodeSandboxTimeout   = "SANDBOX_TIMEOUT"
	ErrCodeSandboxBusy      = "SANDBOX_BUSY"
	ErrCodeTypstCompileFail = "TYPST_COMPILE_ERROR"
)

// DiagramRenderCodeRequest is the request payload for POST /v2/diagram/render-code.
type DiagramRenderCodeRequest struct {
	Code           string   `json:"code"`
	RenderPNG      *bool    `json:"render_png,omitempty"`
	Zoom           *float64 `json:"zoom,omitempty"`
	OutputRelKey   string   `json:"output_rel_key,omitempty"`
	ExpectedLabels []string `json:"expected_labels,omitempty"`
	ExpectedPanels []string `json:"expected_panels,omitempty"`
	TimeoutSec     *float64 `json:"timeout_sec,omitempty"`
}

// GlyphCoverage reports font glyph coverage for rendered SVG text elements.
type GlyphCoverage struct {
	LoadedFonts  []string `json:"loaded_fonts"`
	UniqueChars  int      `json:"unique_chars"`
	MissingChars []string `json:"missing_chars"`
	ZeroTofu     bool     `json:"zero_tofu"`
}

// DiagramRenderCodeResponse is the response payload for POST /v2/diagram/render-code.
type DiagramRenderCodeResponse struct {
	SVG             string        `json:"svg"`
	SanitizedSHA256 string        `json:"sanitized_sha256"`
	PNGBase64       string        `json:"png_b64,omitempty"`
	OutputRelKey    string        `json:"output_rel_key,omitempty"`
	Width           int           `json:"width"`
	Height          int           `json:"height"`
	GlyphCoverage   GlyphCoverage `json:"glyph_coverage"`
	Warnings        []string      `json:"warnings"`
	Landlock        string        `json:"landlock"`
	ElapsedMs       float64       `json:"elapsed_ms"`
}

// PNGBytes decodes PNGBase64 when inline PNG output was requested.
func (r *DiagramRenderCodeResponse) PNGBytes() ([]byte, error) {
	if r == nil || r.PNGBase64 == "" {
		return nil, nil
	}
	return base64.StdEncoding.DecodeString(r.PNGBase64)
}

// PDFRenderSVGRequest is the request payload for POST /v2/pdf/render-svg.
type PDFRenderSVGRequest struct {
	SVG          string `json:"svg"`
	Title        string `json:"title,omitempty"`
	OutputRelKey string `json:"output_rel_key,omitempty"`
}

// PDFRenderSVGResponse is the response payload for POST /v2/pdf/render-svg.
type PDFRenderSVGResponse struct {
	PDFBase64       string  `json:"pdf_b64,omitempty"`
	OutputRelKey    string  `json:"output_rel_key,omitempty"`
	PDFBytes        int     `json:"pdf_bytes"`
	SanitizedSHA256 string  `json:"sanitized_sha256"`
	ElapsedMs       float64 `json:"elapsed_ms"`
}

// DecodedPDFBytes decodes PDFBase64 when inline PDF output was requested.
func (r *PDFRenderSVGResponse) DecodedPDFBytes() ([]byte, error) {
	if r == nil || r.PDFBase64 == "" {
		return nil, nil
	}
	return base64.StdEncoding.DecodeString(r.PDFBase64)
}

// RenderDiagramCode executes a restricted hb_draw geometry script in the py-tools sandbox.
func (c *Client) RenderDiagramCode(ctx context.Context, req DiagramRenderCodeRequest) (*DiagramRenderCodeResponse, error) {
	if req.Code == "" {
		return nil, errors.New("py-tools /v2/diagram/render-code: code is required")
	}
	var resp DiagramRenderCodeResponse
	if err := c.postJSONWithRetry(ctx, "/v2/diagram/render-code", req, &resp); err != nil {
		return nil, err
	}
	if resp.SVG == "" {
		return nil, errors.New("py-tools /v2/diagram/render-code returned empty svg")
	}
	return &resp, nil
}

// RenderSVGToVectorPDF compiles a sanitized SVG into a single-page true-vector PDF via Typst.
func (c *Client) RenderSVGToVectorPDF(ctx context.Context, req PDFRenderSVGRequest) (*PDFRenderSVGResponse, error) {
	if req.SVG == "" {
		return nil, errors.New("py-tools /v2/pdf/render-svg: svg is required")
	}
	var resp PDFRenderSVGResponse
	if err := c.postJSONWithRetry(ctx, "/v2/pdf/render-svg", req, &resp); err != nil {
		return nil, err
	}
	if resp.PDFBytes <= 0 {
		return nil, fmt.Errorf("py-tools /v2/pdf/render-svg returned invalid pdf_bytes=%d", resp.PDFBytes)
	}
	return &resp, nil
}
