package extract

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

func diagramFixture(t *testing.T, answer func(string) any, render http.HandlerFunc) SynthesizeDiagramInput {
	t.Helper()
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var req struct {
			Max    int    `json:"max_tokens"`
			Effort string `json:"reasoning_effort"`
		}
		if json.Unmarshal(raw, &req) != nil || req.Max != 16384 || req.Effort != "high" {
			t.Errorf("unexpected model budgets %+v", req)
		}
		args, _ := json.Marshal(answer(string(raw)))
		quoted, _ := json.Marshal(string(args))
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", quoted)
	}))
	t.Cleanup(llm.Close)
	sandbox := httptest.NewServer(render)
	t.Cleanup(sandbox.Close)
	client, err := pytools.NewClient(pytools.Config{BaseURL: sandbox.URL})
	if err != nil {
		t.Fatal(err)
	}
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llm.Client()
	src := image.NewRGBA(image.Rect(0, 0, 80, 80))
	for y := 0; y < 80; y++ {
		for x := 0; x < 80; x++ {
			src.SetRGBA(x, y, color.RGBA{R: 230, A: 255})
		}
	}
	var b bytes.Buffer
	if err := png.Encode(&b, src); err != nil {
		t.Fatal(err)
	}
	return SynthesizeDiagramInput{
		Engine: agent.NewReActEngine(gw), PyTools: client, FigureKind: "geometry", StemLatex: "求 Rt△ABC 面积 S，单位 cm。",
		Config:         agent.ModelConfig{API: providers.APIOpenAICompletions, BaseURL: llm.URL, Model: "codex/gpt-6.3-astra", Thinking: "high", APIKey: "test"},
		ReferenceImage: &agent.PageImage{Page: 1, MimeType: "image/png", Data: base64.StdEncoding.EncodeToString(b.Bytes())},
	}
}

func checkDiagramPair(t *testing.T, body string) {
	t.Helper()
	const prefix = "data:image/png;base64,"
	if strings.Count(body, prefix) != 1 || strings.Contains(body, "Canvas()") || !strings.Contains(body, "missing_label:E") {
		t.Error("critic must see just the comparison and the isolated label warning")
		return
	}
	_, encoded, _ := strings.Cut(body, prefix)
	data, _, _ := strings.Cut(encoded, "\"")
	raw, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		t.Error(err)
		return
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Error(err)
		return
	}
	b := img.Bounds()
	red, green, _, _ := img.At(b.Dx()/4, b.Dy()/2).RGBA()
	if red < 50000 || green > 1000 {
		t.Error("left image lost original red ink")
	}
	ink := 0
	for y := 0; y < b.Dy(); y++ {
		for x := b.Dx() / 2; x < b.Dx(); x++ {
			r, _, _, _ := img.At(x, y).RGBA()
			if r < 30000 {
				ink++
			}
		}
	}
	if ink < 100 {
		t.Error("right image missing rendered geometry")
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestHbDrawRealSandboxDualGate(t *testing.T) {
	var draws, reviews atomic.Int32
	in := diagramFixture(t, func(body string) any {
		switch {
		case strings.Contains(body, "先独立辨认"):
			return diagramLabels{Required: []string{"E", "O"}, Allowed: []string{"A", "B", "C"}, Panels: []string{"图1"}}
		case strings.Contains(body, "独立视觉审查"):
			checkDiagramPair(t, body)
			verdict := diagramVerdict{Topology: true, Markers: true, Labels: true, Panels: true, NoSpoiler: reviews.Add(1) == 2, Anomaly: "原卷有红笔改字"}
			if !verdict.NoSpoiler {
				verdict.Correction = "去掉底边手写 5"
			}
			return verdict
		default:
			n := draws.Add(1)
			if n == 1 {
				return map[string]string{"code": "c=Canvas()"}
			}
			if n == 2 && !strings.Contains(body, "empty_geometry") || n == 3 && !strings.Contains(body, "去掉底边手写 5") {
				t.Error("retry missing gate feedback")
			}
			code := "c=Canvas()\nc.circle((0,0),1)\nc.text(0,0,'O')\nc.text(-2,2,'图1')"
			if n == 2 {
				code += "\nc.text(0,-2,'5')"
			}
			return map[string]string{"code": code}
		}
	}, func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var req pytools.DiagramRenderCodeRequest
		if r.URL.Path != "/v2/diagram/render-code" || json.Unmarshal(raw, &req) != nil ||
			!slices.Equal(req.RequiredDiagramLabels, []string{"E", "O"}) || req.AllowedLabels == nil ||
			!slices.Equal(*req.AllowedLabels, []string{"A", "B", "C"}) || !slices.Equal(req.ExpectedPanels, []string{"图1"}) || len(req.ExpectedLabels) != 0 {
			t.Error("invalid hb_draw request or mixed label sources")
		}
		cmd := exec.CommandContext(r.Context(), "uv", "run", "--frozen", "python", "-c", `
import json, sys
from fastapi.testclient import TestClient
from app import app
r = TestClient(app).post('/v2/diagram/render-code', json=json.load(sys.stdin))
assert r.status_code == 200, r.text
print(r.text)
`)
		cmd.Dir = "../../../services/py-tools"
		cmd.Stdin = bytes.NewReader(raw)
		resp, err := cmd.Output()
		if err != nil {
			t.Error(err)
			http.Error(w, "render failed", 500)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(resp)
	})
	result, err := SynthesizeQuestionDiagram(t.Context(), in)
	if err != nil || result == nil || !strings.Contains(result.FigureSvg, "<circle") || strings.Contains(result.FigureSvg, ">5<") ||
		result.Attempts != 3 || reviews.Load() != 2 || result.DiagramSpec["source_anomaly"] != "原卷有红笔改字" {
		t.Fatalf("unexpected result %+v err=%v draws=%d reviews=%d", result, err, draws.Load(), reviews.Load())
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestRedrawDiagramRequiresEvidenceAndCapsRetries(t *testing.T) {
	var renders atomic.Int32
	in := diagramFixture(t, func(body string) any {
		if strings.Contains(body, "先独立辨认") {
			return diagramLabels{Required: []string{}, Allowed: []string{}, Panels: []string{}}
		}
		if strings.Contains(body, "独立视觉审查") {
			t.Error("failed render reached critic")
		}
		return map[string]string{"code": "c=Canvas()"}
	}, func(w http.ResponseWriter, r *http.Request) {
		renders.Add(1)
		w.WriteHeader(422)
		io.WriteString(w, `{"error_code":"SVG_SANITIZE_ERROR","detail":"Raw LaTeX"}`)
	})
	in.MaxModelCalls = 2
	got, err := SynthesizeQuestionDiagram(t.Context(), in)
	if got != nil || err == nil || !strings.Contains(err.Error(), "Raw LaTeX") || renders.Load() != 2 {
		t.Fatalf("expected actionable rejection, got %+v %v requests=%d", got, err, renders.Load())
	}
	in.ReferenceImage = nil
	if got, err := SynthesizeQuestionDiagram(t.Context(), in); got != nil || err == nil || !strings.Contains(err.Error(), "裁片") || renders.Load() != 2 {
		t.Fatalf("missing source was accepted: %+v %v", got, err)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestDiagramGateRejectsEachVisualDefect(t *testing.T) {
	for _, defect := range []string{"topology_match", "markers_match", "labels_clean", "panel_layout_match", "no_spoiler"} {
		verdict := map[string]any{
			"topology_match": true, "markers_match": true, "labels_clean": true,
			"panel_layout_match": true, "no_spoiler": true,
			"source_anomaly": "原卷红笔改字", "correction": "",
		}
		verdict[defect] = false
		raw, err := json.Marshal(verdict)
		if err != nil {
			t.Fatal(err)
		}
		var review diagramVerdict
		if err := json.Unmarshal(raw, &review); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(review.failure(), "原卷红笔改字") {
			t.Errorf("defect %s lost the rejection or source anomaly", defect)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestDiagramRecognitionRejectsStageOneArtwork(t *testing.T) {
	raw := map[string]any{
		"stemLatex": "如图", "figureKind": "geometry", "figureSvg": "<svg/>", "figureTikz": "unverified",
		"diagramSpec":       map[string]any{"gate2": "passed"},
		"structuredOptions": []map[string]any{{"key": "A", "contentLatex": "甲", "figureSvg": "<svg/>"}},
		"parts":             []map[string]any{{"partNo": "1", "stemLatex": "作图", "maxScore": 1, "figureSvg": "<svg/>"}},
	}
	data, err := validateSingleQuestionRaw(raw)
	if err != nil {
		t.Fatal(err)
	}
	q := data.(recognizedSingleQ)
	if q.FigureSvg != nil || q.FigureTikz != nil || q.DiagramSpec != nil || len(q.Parts) != 1 || q.Parts[0].FigureSvg != nil ||
		len(q.StructuredOptions) != 1 || q.StructuredOptions[0].FigureSvg != nil {
		t.Fatalf("unverified artwork survived recognition: %+v", q)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestHbDrawBusyAvoidsRepeatedQueues(t *testing.T) {
	var renders atomic.Int32
	in := diagramFixture(t, func(body string) any {
		if strings.Contains(body, "先独立辨认") {
			return diagramLabels{Required: []string{}, Allowed: []string{}, Panels: []string{}}
		}
		return map[string]string{"code": "c=Canvas()\nc.circle((0,0),1)"}
	}, func(w http.ResponseWriter, r *http.Request) {
		renders.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
		io.WriteString(w, `{"error_code":"SANDBOX_BUSY","detail":"quota busy"}`)
	})
	got, err := SynthesizeQuestionDiagram(t.Context(), in)
	if got != nil || err == nil || !strings.Contains(err.Error(), "沙箱繁忙") || renders.Load() != 1 {
		t.Fatalf("expected one queue admission and busy feedback, got %+v %v requests=%d", got, err, renders.Load())
	}
}
