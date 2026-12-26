package pytools

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestRenderDiagramCode_SuccessAndDigestVerification(t *testing.T) {
	svg := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="0" y1="0" x2="10" y2="10"/></svg>`
	pngBytes := []byte("\x89PNG\r\n\x1a\nfake-png")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/diagram/render-code" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		var req DiagramRenderCodeRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch req.Code {
		case "import os":
			w.WriteHeader(http.StatusUnprocessableEntity)
			_ = json.NewEncoder(w).Encode(map[string]string{"detail": "Disallowed AST node: Import", "error_code": ErrCodeSandboxSecurity})
		case "bad_sha":
			_ = json.NewEncoder(w).Encode(DiagramRenderCodeResponse{
				SVG: svg, SanitizedSHA256: "abc123", PNGBase64: base64.StdEncoding.EncodeToString(pngBytes),
				Width: 200, Height: 200, OutputBytes: len(pngBytes), Landlock: "enforced_zero_fs",
			})
		case "timeout":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]string{"detail": "wall-clock timeout", "error_code": ErrCodeSandboxTimeout})
		case "conflict":
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]string{"detail": "exists", "error_code": ErrCodeOutputAlreadyExists})
		case "too_large":
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_ = json.NewEncoder(w).Encode(map[string]string{"detail": "exceeds byte budget"})
		default:
			resp := DiagramRenderCodeResponse{
				SVG: svg, SanitizedSHA256: sha256Hex([]byte(svg)),
				Width: 200, Height: 200, OutputBytes: len(pngBytes),
				GlyphCoverage: GlyphCoverage{LoadedFonts: []string{"NotoSansCJKSC-Subset.otf"}, UniqueChars: 2, MissingChars: []string{}, ZeroTofu: true},
				Gate1:         Gate1Summary{Passed: true, VisibleGeometryCount: 1, PolicyVersion: "gate1-v2"},
				Warnings:      []string{}, Landlock: "enforced_zero_fs", ElapsedMs: 42.5,
			}
			if req.OutputRelKey != "" {
				resp.OutputRelKey = "tenants/" + req.TenantID + "/jobs/" + req.JobID + "/" + req.OutputRelKey
				resp.OutputSHA256 = sha256Hex(pngBytes)
			} else {
				resp.PNGBase64 = base64.StdEncoding.EncodeToString(pngBytes)
			}
			_ = json.NewEncoder(w).Encode(resp)
		}
	}))
	defer srv.Close()

	client, err := NewClient(Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewClient failed: %v", err)
	}

	// Inline PNG success + real SHA-256 verification
	resp, err := client.RenderDiagramCode(context.Background(), DiagramRenderCodeRequest{
		Code: "c = Canvas()\nc.point(0, 0, 'A')", ExpectedLabels: []string{"A"},
	})
	if err != nil {
		t.Fatalf("RenderDiagramCode failed: %v", err)
	}
	if resp.Width != 200 || !resp.Gate1.Passed || resp.Landlock != "enforced_zero_fs" {
		t.Fatalf("unexpected response: %+v", resp)
	}
	decoded, err := resp.PNGBytes()
	if err != nil || string(decoded) != string(pngBytes) {
		t.Fatalf("PNGBytes mismatch: err=%v", err)
	}

	// File output mode requires tenant_id + job_id and validates exact scoped path
	if _, err := client.RenderDiagramCode(context.Background(), DiagramRenderCodeRequest{
		Code: "c = Canvas()", OutputRelKey: "q1.png",
	}); err == nil {
		t.Fatal("expected error when tenant_id/job_id missing")
	}
	fileResp, err := client.RenderDiagramCode(context.Background(), DiagramRenderCodeRequest{
		Code: "c = Canvas()", TenantID: "t1", JobID: "j1", OutputRelKey: "q1.png",
	})
	if err != nil || fileResp.PNGBase64 != "" || fileResp.OutputRelKey != "tenants/t1/jobs/j1/q1.png" {
		t.Fatalf("file mode failed: err=%v resp=%+v", err, fileResp)
	}

	// FastAPI array detail parsing (R2-P1-04)
	arrErr := parseStructuredAPIError("/v2/diagram/render-code", http.StatusUnprocessableEntity,
		strings.NewReader(`{"detail":[{"type":"missing","loc":["body","code"],"msg":"Field required"}]}`))
	if arrErr.Detail != "Field required" {
		t.Fatalf("expected parsed array detail, got %q", arrErr.Detail)
	}

	// Forged SHA-256 rejected by Go client
	if _, err := client.RenderDiagramCode(context.Background(), DiagramRenderCodeRequest{Code: "bad_sha"}); err == nil {
		t.Fatal("expected sha256 mismatch error")
	}

	// Error status taxonomy: 422, 504, 409, 413
	for _, tc := range []struct {
		code   string
		status int
		errKey string
	}{
		{"import os", http.StatusUnprocessableEntity, ErrCodeSandboxSecurity},
		{"timeout", http.StatusGatewayTimeout, ErrCodeSandboxTimeout},
		{"conflict", http.StatusConflict, ErrCodeOutputAlreadyExists},
		{"too_large", http.StatusRequestEntityTooLarge, ""},
	} {
		_, err := client.RenderDiagramCode(context.Background(), DiagramRenderCodeRequest{Code: tc.code})
		if StatusCode(err) != tc.status {
			t.Fatalf("code=%s: want HTTP %d, got %d (%v)", tc.code, tc.status, StatusCode(err), err)
		}
		if tc.errKey != "" {
			if apiErr, ok := err.(*APIError); !ok || apiErr.ErrorCode != tc.errKey {
				t.Fatalf("code=%s: want error_code=%s, got %+v", tc.code, tc.errKey, err)
			}
		}
	}

	// Context cancellation
	ctx, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
	defer cancel()
	time.Sleep(time.Millisecond)
	if _, err := client.RenderDiagramCode(ctx, DiagramRenderCodeRequest{Code: "c = Canvas()"}); err == nil {
		t.Fatal("expected context deadline error")
	}
}

func TestRenderSVGToVectorPDF_SuccessAndErrors(t *testing.T) {
	svg := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="0" y1="0" x2="10" y2="10"/></svg>`
	pdfBytes := []byte("%PDF-1.7\n%vector-test\n")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/pdf/render-svg" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		var req PDFRenderSVGRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if req.Title == "server_err" {
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]string{"detail": "internal", "error_code": ErrCodeSandboxInternal})
			return
		}
		resp := PDFRenderSVGResponse{
			PDFBytes:        len(pdfBytes),
			SanitizedSHA256: sha256Hex([]byte(svg)),
			GlyphCoverage:   GlyphCoverage{LoadedFonts: []string{"NotoSansCJKSC-Subset.otf"}, UniqueChars: 2, MissingChars: []string{}, ZeroTofu: true},
			ElapsedMs:       3.8,
		}
		if req.OutputRelKey != "" {
			resp.OutputRelKey = "tenants/" + req.TenantID + "/jobs/" + req.JobID + "/" + req.OutputRelKey
			resp.OutputSHA256 = sha256Hex(pdfBytes)
		} else {
			resp.PDFBase64 = base64.StdEncoding.EncodeToString(pdfBytes)
		}
		_ = json.NewEncoder(w).Encode(resp)
	}))
	defer srv.Close()

	client, err := NewClient(Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewClient failed: %v", err)
	}
	resp, err := client.RenderSVGToVectorPDF(context.Background(), PDFRenderSVGRequest{SVG: svg, Title: "图1"})
	if err != nil {
		t.Fatalf("RenderSVGToVectorPDF failed: %v", err)
	}
	decoded, err := resp.DecodedPDFBytes()
	if err != nil || string(decoded) != string(pdfBytes) {
		t.Fatalf("DecodedPDFBytes mismatch: err=%v", err)
	}
	if _, err := client.RenderSVGToVectorPDF(context.Background(), PDFRenderSVGRequest{SVG: svg, Title: "server_err"}); StatusCode(err) != http.StatusInternalServerError {
		t.Fatalf("expected 500, got %v", err)
	}
}
