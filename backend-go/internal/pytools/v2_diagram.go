package pytools

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"path"
	"strings"
)

const (
	MaxDiagramCodeBytes                = 32768
	MaxDiagramSVGBytes                 = 100000
	MaxDiagramPDFTitleLen              = 200
	MaxDiagramOwnerIDLen               = 64
	MaxDiagramOutputRelKeyLen          = 256
	MaxDiagramLabels                   = 32
	MaxDiagramPanels                   = 12
	MaxDiagramPolicyVersionLen         = 32
	MinDiagramGate1ReceiptLen          = 16
	MaxDiagramGate1ReceiptLen          = 4096
	MinDiagramZoom                     = 1.0
	MaxDiagramZoom                     = 4.0
	DefaultDiagramZoom                 = 2.0
	MinDiagramTimeoutSec               = 0.5
	MaxDiagramTimeoutSec               = 10.0
	DefaultDiagramTimeout              = 4.0
	ErrCodeSandboxSecurity             = "SANDBOX_SECURITY_ERROR"
	ErrCodeSVGSanitize                 = "SVG_SANITIZE_ERROR"
	ErrCodeSVGDigestMismatch           = "SVG_DIGEST_MISMATCH"
	ErrCodePolicyVersionMismatch       = "POLICY_VERSION_MISMATCH"
	ErrCodeValidationError             = "VALIDATION_ERROR"
	ErrCodeRequestTooLarge             = "REQUEST_TOO_LARGE"
	ErrCodeSandboxTimeout              = "SANDBOX_TIMEOUT"
	ErrCodeSandboxResourceLimit        = "SANDBOX_RESOURCE_LIMIT"
	ErrCodeSandboxIsolationUnavailable = "SANDBOX_ISOLATION_UNAVAILABLE"
	ErrCodeSandboxBusy                 = "SANDBOX_BUSY"
	ErrCodeSandboxInternal             = "SANDBOX_INTERNAL_ERROR"
	ErrCodeGate1Failed                 = "GATE1_FAILED"
	ErrCodeInvalidGate1Receipt         = "INVALID_GATE1_RECEIPT"
	ErrCodeGate1ReceiptRequired        = "GATE1_RECEIPT_REQUIRED"
	ErrCodeMissingGlyphs               = "MISSING_GLYPHS"
	ErrCodeOutputAlreadyExists         = "OUTPUT_ALREADY_EXISTS"
	ErrCodeRenderTimeout               = "RENDER_TIMEOUT"
)

// DiagramRenderCodeRequest is the request payload for POST /v2/diagram/render-code.
type DiagramRenderCodeRequest struct {
	Code                  string    `json:"code"`
	RenderPNG             *bool     `json:"render_png,omitempty"`
	Zoom                  *float64  `json:"zoom,omitempty"`
	TenantID              string    `json:"tenant_id,omitempty"`
	JobID                 string    `json:"job_id,omitempty"`
	OutputRelKey          string    `json:"output_rel_key,omitempty"`
	ExpectedLabels        []string  `json:"expected_labels,omitempty"`
	RequiredDiagramLabels []string  `json:"required_diagram_labels,omitempty"`
	AllowedLabels         *[]string `json:"allowed_labels,omitempty"` // Explicit [] enables visual review even for an unlabeled source.
	ExpectedPanels        []string  `json:"expected_panels,omitempty"`
	TimeoutSec            *float64  `json:"timeout_sec,omitempty"`
}

// GlyphCoverage reports font glyph coverage for rendered SVG text elements.
type GlyphCoverage struct {
	LoadedFonts  []string `json:"loaded_fonts"`
	UniqueChars  int      `json:"unique_chars"`
	MissingChars []string `json:"missing_chars"`
	ZeroTofu     bool     `json:"zero_tofu"`
}

// Gate1Summary reports deterministic Gate 1 static checks.
type Gate1Summary struct {
	Passed               bool      `json:"passed"`
	BlockingErrors       []string  `json:"blocking_errors"`
	Warnings             []string  `json:"warnings"`
	MissingLabels        []string  `json:"missing_labels"`
	MissingPanels        []string  `json:"missing_panels"`
	VisibleGeometryCount int       `json:"visible_geometry_count"`
	ContentBounds        []float64 `json:"content_bounds"`
	TextCollisions       []string  `json:"text_collisions"`
	CollisionCount       int       `json:"collision_count"`
	MissingGlyphs        []string  `json:"missing_glyphs"`
	PolicyVersion        string    `json:"policy_version"`
}

// DiagramRenderCodeResponse is the response payload for POST /v2/diagram/render-code.
type DiagramRenderCodeResponse struct {
	SVG             string        `json:"svg"`
	SanitizedSHA256 string        `json:"sanitized_sha256"`
	PNGBase64       string        `json:"png_b64,omitempty"`
	OutputRelKey    string        `json:"output_rel_key,omitempty"`
	OutputSHA256    string        `json:"output_sha256,omitempty"`
	OutputBytes     int           `json:"output_bytes"`
	Width           int           `json:"width"`
	Height          int           `json:"height"`
	GlyphCoverage   GlyphCoverage `json:"glyph_coverage"`
	Gate1           Gate1Summary  `json:"gate1"`
	Gate1Receipt    string        `json:"gate1_receipt,omitempty"`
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
	SVG                   string   `json:"svg"`
	Title                 string   `json:"title,omitempty"`
	TenantID              string   `json:"tenant_id,omitempty"`
	JobID                 string   `json:"job_id,omitempty"`
	OutputRelKey          string   `json:"output_rel_key,omitempty"`
	ExpectedSHA256        string   `json:"expected_sha256,omitempty"`
	ExpectedLabels        []string `json:"expected_labels,omitempty"`
	ExpectedPanels        []string `json:"expected_panels,omitempty"`
	ExpectedPolicyVersion string   `json:"expected_policy_version,omitempty"`
	Gate1Receipt          string   `json:"gate1_receipt,omitempty"`
	RequireReceipt        bool     `json:"require_receipt,omitempty"`
}

// PDFRenderSVGResponse is the response payload for POST /v2/pdf/render-svg.
type PDFRenderSVGResponse struct {
	PDFBase64       string        `json:"pdf_b64,omitempty"`
	OutputRelKey    string        `json:"output_rel_key,omitempty"`
	OutputSHA256    string        `json:"output_sha256,omitempty"`
	PDFBytes        int           `json:"pdf_bytes"`
	SanitizedSHA256 string        `json:"sanitized_sha256"`
	GlyphCoverage   GlyphCoverage `json:"glyph_coverage"`
	ElapsedMs       float64       `json:"elapsed_ms"`
}

// DecodedPDFBytes decodes PDFBase64 when inline PDF output was requested.
func (r *PDFRenderSVGResponse) DecodedPDFBytes() ([]byte, error) {
	if r == nil || r.PDFBase64 == "" {
		return nil, nil
	}
	return base64.StdEncoding.DecodeString(r.PDFBase64)
}

func isValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func expectedScopedKey(tenantID, jobID, relKey string) string {
	return fmt.Sprintf("tenants/%s/jobs/%s/%s", tenantID, jobID, path.Clean(strings.TrimSpace(relKey)))
}

// RenderDiagramCode executes a restricted hb_draw geometry script in the py-tools sandbox.
func (c *Client) RenderDiagramCode(ctx context.Context, req DiagramRenderCodeRequest) (*DiagramRenderCodeResponse, error) {
	if req.Code == "" {
		return nil, errors.New("py-tools /v2/diagram/render-code: code is required")
	}
	if req.OutputRelKey != "" && (req.TenantID == "" || req.JobID == "") {
		return nil, errors.New("py-tools /v2/diagram/render-code: tenant_id and job_id are required with output_rel_key")
	}
	var resp DiagramRenderCodeResponse
	if err := c.postJSONWithRetry(ctx, "/v2/diagram/render-code", req, &resp); err != nil {
		return nil, err
	}
	if resp.SVG == "" {
		return nil, errors.New("py-tools /v2/diagram/render-code returned empty svg")
	}
	actualSum := sha256.Sum256([]byte(resp.SVG))
	actualHex := hex.EncodeToString(actualSum[:])
	if !isValidSHA256Hex(resp.SanitizedSHA256) || resp.SanitizedSHA256 != actualHex {
		return nil, fmt.Errorf("py-tools /v2/diagram/render-code sha256 mismatch: got %q, actual %q", resp.SanitizedSHA256, actualHex)
	}
	wantPNG := req.RenderPNG == nil || *req.RenderPNG
	if wantPNG {
		if req.OutputRelKey != "" {
			wantKey := expectedScopedKey(req.TenantID, req.JobID, req.OutputRelKey)
			if resp.PNGBase64 != "" || resp.OutputRelKey != wantKey || !isValidSHA256Hex(resp.OutputSHA256) || resp.OutputBytes <= 0 {
				return nil, fmt.Errorf("py-tools /v2/diagram/render-code invalid scoped file output: got %q want %q", resp.OutputRelKey, wantKey)
			}
		} else if resp.PNGBase64 == "" || resp.OutputRelKey != "" {
			return nil, errors.New("py-tools /v2/diagram/render-code invalid inline png response")
		}
	}
	return &resp, nil
}

// RenderSVGToVectorPDF compiles a sanitized SVG into a single-page true-vector PDF via Typst.
func (c *Client) RenderSVGToVectorPDF(ctx context.Context, req PDFRenderSVGRequest) (*PDFRenderSVGResponse, error) {
	if req.SVG == "" {
		return nil, errors.New("py-tools /v2/pdf/render-svg: svg is required")
	}
	if req.OutputRelKey != "" && (req.TenantID == "" || req.JobID == "") {
		return nil, errors.New("py-tools /v2/pdf/render-svg: tenant_id and job_id are required with output_rel_key")
	}
	var resp PDFRenderSVGResponse
	if err := c.postJSONWithRetry(ctx, "/v2/pdf/render-svg", req, &resp); err != nil {
		return nil, err
	}
	if resp.PDFBytes <= 0 {
		return nil, fmt.Errorf("py-tools /v2/pdf/render-svg returned invalid pdf_bytes=%d", resp.PDFBytes)
	}
	if !isValidSHA256Hex(resp.SanitizedSHA256) {
		return nil, fmt.Errorf("py-tools /v2/pdf/render-svg returned invalid sanitized_sha256=%q", resp.SanitizedSHA256)
	}
	if req.ExpectedSHA256 != "" && !strings.EqualFold(resp.SanitizedSHA256, req.ExpectedSHA256) {
		return nil, fmt.Errorf("py-tools /v2/pdf/render-svg sha256 mismatch: got %q want %q", resp.SanitizedSHA256, req.ExpectedSHA256)
	}
	if req.OutputRelKey != "" {
		wantKey := expectedScopedKey(req.TenantID, req.JobID, req.OutputRelKey)
		if resp.PDFBase64 != "" || resp.OutputRelKey != wantKey || !isValidSHA256Hex(resp.OutputSHA256) {
			return nil, fmt.Errorf("py-tools /v2/pdf/render-svg invalid scoped file output: got %q want %q", resp.OutputRelKey, wantKey)
		}
	} else if resp.PDFBase64 == "" || resp.OutputRelKey != "" {
		return nil, errors.New("py-tools /v2/pdf/render-svg invalid inline pdf response")
	}
	return &resp, nil
}

// RenderApprovedSVGToVectorPDF compiles an approved candidate SVG into formal vector PDF,
// requiring trusted tenant_id, job_id, and a server-signed Gate1Receipt (R3-P1-01 & R4-P1-01).
func (c *Client) RenderApprovedSVGToVectorPDF(ctx context.Context, req PDFRenderSVGRequest) (*PDFRenderSVGResponse, error) {
	if req.TenantID == "" || req.JobID == "" {
		return nil, errors.New("py-tools /v2/pdf/render-svg: tenant_id and job_id are required for formal export")
	}
	if req.Gate1Receipt == "" {
		return nil, errors.New("py-tools /v2/pdf/render-svg: gate1_receipt is required for formal export")
	}
	req.RequireReceipt = true
	return c.RenderSVGToVectorPDF(ctx, req)
}
