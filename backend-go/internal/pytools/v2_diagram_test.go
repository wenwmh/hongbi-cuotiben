package pytools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRenderDiagramCode_SuccessAndStructuredError(t *testing.T) {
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
		if req.Code == "import os" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnprocessableEntity)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"detail":     "Disallowed AST node: Import",
				"error_code": ErrCodeSandboxSecurity,
			})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(DiagramRenderCodeResponse{
			SVG:             `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="0" y1="0" x2="10" y2="10"/></svg>`,
			SanitizedSHA256: "abc123",
			PNGBase64:       base64.StdEncoding.EncodeToString(pngBytes),
			Width:           200,
			Height:          200,
			GlyphCoverage:   GlyphCoverage{LoadedFonts: []string{"NotoSansCJKSC-Subset.otf"}, UniqueChars: 2, MissingChars: []string{}, ZeroTofu: true},
			Warnings:        []string{},
			Landlock:        "enforced_zero_fs",
			ElapsedMs:       42.5,
		})
	}))
	defer srv.Close()

	client, err := NewClient(Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewClient failed: %v", err)
	}
	resp, err := client.RenderDiagramCode(context.Background(), DiagramRenderCodeRequest{
		Code:           "c = Canvas()\nc.point(0, 0, 'A')",
		ExpectedLabels: []string{"A"},
	})
	if err != nil {
		t.Fatalf("RenderDiagramCode failed: %v", err)
	}
	if resp.Width != 200 || resp.Height != 200 || !resp.GlyphCoverage.ZeroTofu || resp.Landlock != "enforced_zero_fs" {
		t.Fatalf("unexpected response: %+v", resp)
	}
	decoded, err := resp.PNGBytes()
	if err != nil || string(decoded) != string(pngBytes) {
		t.Fatalf("PNGBytes mismatch: err=%v got=%q", err, decoded)
	}

	_, err = client.RenderDiagramCode(context.Background(), DiagramRenderCodeRequest{Code: "import os"})
	if err == nil {
		t.Fatal("expected security error")
	}
	if StatusCode(err) != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422, got %d (%v)", StatusCode(err), err)
	}
	apiErr, ok := err.(*APIError)
	if !ok || apiErr.ErrorCode != ErrCodeSandboxSecurity {
		t.Fatalf("expected error_code=%s, got %+v", ErrCodeSandboxSecurity, err)
	}
}

func TestRenderSVGToVectorPDF_Success(t *testing.T) {
	pdfBytes := []byte("%PDF-1.7\n%vector-test\n")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/pdf/render-svg" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		var req PDFRenderSVGRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(PDFRenderSVGResponse{
			PDFBase64:       base64.StdEncoding.EncodeToString(pdfBytes),
			PDFBytes:        len(pdfBytes),
			SanitizedSHA256: "deadbeef",
			ElapsedMs:       3.8,
		})
	}))
	defer srv.Close()

	client, err := NewClient(Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewClient failed: %v", err)
	}
	resp, err := client.RenderSVGToVectorPDF(context.Background(), PDFRenderSVGRequest{
		SVG:   `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="0" y1="0" x2="10" y2="10"/></svg>`,
		Title: "图1",
	})
	if err != nil {
		t.Fatalf("RenderSVGToVectorPDF failed: %v", err)
	}
	decoded, err := resp.DecodedPDFBytes()
	if err != nil || string(decoded) != string(pdfBytes) {
		t.Fatalf("DecodedPDFBytes mismatch: err=%v got=%q", err, decoded)
	}
}
