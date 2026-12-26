package extract

import (
	"context"
	"encoding/json"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

// Real cross-tier SVG parity: executes FastAPI /v2/diagram/render-code and feeds
// the returned SVG through Go's production extract.SanitizeSVG sanitizer (R2-P1-05).
func TestDiagramSandboxRealGoExtractSVGParity(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "uv", "run", "--frozen", "python", "-c", `
from fastapi.testclient import TestClient
from app import app
c = TestClient(app)
r = c.post('/v2/diagram/render-code', json={
    'code': 'c = Canvas()\nc.circle((0, 0), 1.5)\nc.segment((-2, 0), (2, 0))\nc.point(0, 0, "O", pos="S")\nc.math_text(1, 1, r"\\angle AOB = 30^\\circ, \\sim")',
    'render_png': True,
    'expected_labels': ['O'],
})
assert r.status_code == 200, r.text
print(r.text)
`)
	cmd.Dir = "../../../services/py-tools"
	raw, err := cmd.Output()
	if err != nil {
		t.Fatalf("FastAPI /v2/diagram/render-code failed: %v", err)
	}
	var resp pytools.DiagramRenderCodeResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if !resp.Gate1.Passed || !resp.GlyphCoverage.ZeroTofu {
		t.Fatalf("expected Gate 1 pass & zero tofu: %+v", resp)
	}
	goClean := SanitizeSVG(resp.SVG)
	if goClean == "" {
		t.Fatal("extract.SanitizeSVG rejected Python diagram_sandbox SVG")
	}
	for _, token := range []string{"<circle ", "<line ", "<text ", "∠ AOB", "30°", "∼"} {
		if !strings.Contains(goClean, token) {
			t.Fatalf("extract.SanitizeSVG dropped expected token %q; got: %s", token, goClean)
		}
	}
	if strings.Contains(goClean, "font-style=") {
		t.Fatalf("unexpected font-style attribute: %s", goClean)
	}
}
