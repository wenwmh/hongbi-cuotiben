package providers_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

func TestProviders_VisionProbeAndConfigStaleness_PG16(t *testing.T) {
	var rejectVision atomic.Bool
	var sawPNG16x16 atomic.Bool

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		bodyStr := string(raw)
		hasImage := strings.Contains(bodyStr, "data:image/png;base64,")
		if hasImage {
			idx := strings.Index(bodyStr, "data:image/png;base64,")
			rest := bodyStr[idx+len("data:image/png;base64,"):]
			if end := strings.IndexByte(rest, '"'); end > 0 {
				if pngBytes, err := base64.StdEncoding.DecodeString(rest[:end]); err == nil {
					if cfg, err := png.DecodeConfig(bytes.NewReader(pngBytes)); err == nil && cfg.Width == 16 && cfg.Height == 16 {
						sawPNG16x16.Store(true)
					}
				}
			}
			if rejectVision.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"message":"model does not support image_url multimodal input"}}`))
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"{\"ok\":true}"}}],"usage":{"prompt_tokens":20,"completion_tokens":5}}`))
	}))
	defer upstream.Close()

	f := newFixture(t, netguard.Options{AllowLoopbackForTest: true})
	admin := f.seedUser("u-adm-vis", "admin_vis", "admin", "AdminVision_12345!")

	cRec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name":    "主批改多模态引擎",
		"api":     "openai-completions",
		"baseUrl": upstream.URL + "/v1",
		"model":   "gpt-4o",
		"apiKey":  "sk-vision-key-1",
	}, admin)
	if cRec.Code != http.StatusCreated {
		t.Fatalf("create provider: %d %s", cRec.Code, cRec.Body.String())
	}
	created := decode[providers.ProviderView](t, cRec)
	if created.VisionVerified != nil || created.ProbeStale || created.LastTestStatus != nil {
		t.Fatalf("untested provider must omit visionVerified & lastTestStatus and start non-stale, got %+v", created)
	}
	if strings.Contains(cRec.Body.String(), `"visionVerified"`) || strings.Contains(cRec.Body.String(), `"lastTestStatus"`) {
		t.Fatalf("untested provider JSON must omit visionVerified & lastTestStatus (omitempty): %s", cRec.Body.String())
	}

	// 1. Default POST /providers/{id}/test verifies both text and 16x16 PNG vision.
	tRec := f.doJSON(http.MethodPost, "/providers/"+created.ID+"/test", nil, admin)
	if tRec.Code != http.StatusOK {
		t.Fatalf("test provider: %d %s", tRec.Code, tRec.Body.String())
	}
	tRes := decode[providers.TestProviderResponse](t, tRec)
	if !tRes.OK || !tRes.TextOK || tRes.VisionOK == nil || !*tRes.VisionOK || tRes.VisionError != "" || tRes.ProbeStale || tRes.TestedAt == "" {
		t.Fatalf("unexpected vision probe response: %+v", tRes)
	}
	if !sawPNG16x16.Load() {
		t.Fatal("expected synthetic 16x16 PNG image in vision probe payload")
	}

	// GET /providers reflects persisted ok + visionVerified=true + probeStale=false.
	list := decode[[]providers.ProviderView](t, f.doJSON(http.MethodGet, "/providers", nil, admin))
	if len(list) != 1 || list[0].VisionVerified == nil || !*list[0].VisionVerified || list[0].ProbeStale || list[0].LastTestStatus == nil || *list[0].LastTestStatus != "ok" || list[0].VisionTestedAt == nil {
		t.Fatalf("unexpected GET /providers after vision probe: %+v", list)
	}

	// 2. Non-connection metadata edit (name, pricing) must NOT mark probeStale or drop visionVerified.
	pMeta := decode[providers.ProviderView](t, f.doJSON(http.MethodPatch, "/providers/"+created.ID, map[string]any{
		"name":      "主批改引擎（重命名）",
		"inputCost": 2.5,
	}, admin))
	if pMeta.ProbeStale || pMeta.VisionVerified == nil || !*pMeta.VisionVerified {
		t.Fatalf("renaming/pricing change must not invalidate vision verification: %+v", pMeta)
	}

	// 3. Changing model (or baseUrl / apiKey) MUST mark probeStale=true and omit visionVerified (nil, never misleading false)!
	staleRec := f.doJSON(http.MethodPatch, "/providers/"+created.ID, map[string]any{
		"model": "custom-text-relay-v1",
	}, admin)
	pStale := decode[providers.ProviderView](t, staleRec)
	if !pStale.ProbeStale || pStale.VisionVerified != nil || strings.Contains(staleRec.Body.String(), `"visionVerified"`) {
		t.Fatalf("changing model must flip probeStale=true and omit visionVerified, got %+v (%s)", pStale, staleRec.Body.String())
	}

	// 4. Text succeeds, vision fails -> HTTP 200 with textOk=true, visionOk=false, ok=false, sanitized visionError.
	rejectVision.Store(true)
	vfRec := f.doJSON(http.MethodPost, "/providers/"+created.ID+"/test", map[string]any{"verifyVision": true}, admin)
	if vfRec.Code != http.StatusOK {
		t.Fatalf("expected 200 JSON with visionError when textOk && !visionOk, got %d %s", vfRec.Code, vfRec.Body.String())
	}
	var vfRes providers.TestProviderResponse
	if err := json.Unmarshal(vfRec.Body.Bytes(), &vfRes); err != nil {
		t.Fatalf("unmarshal vfRes: %v", err)
	}
	if vfRes.OK || !vfRes.TextOK || vfRes.VisionOK == nil || *vfRes.VisionOK || !strings.Contains(vfRes.VisionError, "不支持图像识别") || vfRes.ProbeStale {
		t.Fatalf("unexpected vision failure payload: %+v", vfRes)
	}
	gotVF := decode[providers.ProviderView](t, f.doJSON(http.MethodGet, "/providers/"+created.ID, nil, admin))
	if gotVF.VisionVerified == nil || *gotVF.VisionVerified || gotVF.ProbeStale || gotVF.LastTestStatus == nil || *gotVF.LastTestStatus != "vision_failed" {
		t.Fatalf("unexpected provider view after vision_failed: %+v", gotVF)
	}

	// 5. Explicit verifyVision=false skips vision probe: visionOk is omitted (nil) and ProviderView.VisionVerified becomes nil.
	txtRec := f.doJSON(http.MethodPost, "/providers/"+created.ID+"/test", map[string]any{"verifyVision": false}, admin)
	txtOnly := decode[providers.TestProviderResponse](t, txtRec)
	if !txtOnly.OK || !txtOnly.TextOK || txtOnly.VisionOK != nil || txtOnly.VisionError != "" || strings.Contains(txtRec.Body.String(), `"visionOk"`) {
		t.Fatalf("verifyVision=false expected ok=true textOk=true visionOk omitted, got %+v (%s)", txtOnly, txtRec.Body.String())
	}
	gotTxt := decode[providers.ProviderView](t, f.doJSON(http.MethodGet, "/providers/"+created.ID, nil, admin))
	if gotTxt.VisionVerified != nil || gotTxt.LastTestStatus == nil || *gotTxt.LastTestStatus != "ok" {
		t.Fatalf("text-only tested provider must omit visionVerified and set lastTestStatus=ok, got %+v", gotTxt)
	}

	// 6. Changing apiKey also marks probeStale=true until re-tested.
	pKeyStale := decode[providers.ProviderView](t, f.doJSON(http.MethodPatch, "/providers/"+created.ID, map[string]any{
		"apiKey": "sk-vision-key-2",
	}, admin))
	if !pKeyStale.ProbeStale || pKeyStale.VisionVerified != nil {
		t.Fatalf("changing apiKey must flip probeStale=true and omit visionVerified, got %+v", pKeyStale)
	}
}
