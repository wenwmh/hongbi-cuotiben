package providers

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

type fakeTimeoutErr struct{}

func (fakeTimeoutErr) Error() string   { return "net/http: TLS handshake timeout" }
func (fakeTimeoutErr) Timeout() bool   { return true }
func (fakeTimeoutErr) Temporary() bool { return true }

type blockingReadStore struct {
	started chan struct{}
	release chan struct{}
	data    []byte
	mu      sync.Mutex
	puts    int
}

func (s *blockingReadStore) Get(_ context.Context, _ string, _ int64) ([]byte, error) {
	select {
	case s.started <- struct{}{}:
	default:
	}
	<-s.release
	return s.data, nil
}

func (s *blockingReadStore) Put(_ context.Context, _ string, data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.puts++
	s.data = append([]byte(nil), data...)
	return nil
}

func (s *blockingReadStore) PutStream(_ context.Context, key string, r io.Reader, _ int64) error {
	b, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	return s.Put(context.Background(), key, b)
}

func (s *blockingReadStore) Delete(_ context.Context, _ string) error { return nil }

func TestRemediation_BuildProbeRequestOpenAIMaxCompletionTokens(t *testing.T) {
	_, _, payloadOfficial, err := buildProbeRequest(ProbeTarget{
		API:     APIOpenAICompletions,
		BaseURL: "https://api.openai.com/v1",
		Model:   "gpt-5",
		APIKey:  "sk-test",
	})
	if err != nil {
		t.Fatalf("buildProbeRequest official: %v", err)
	}
	if _, ok := payloadOfficial["max_completion_tokens"]; !ok {
		t.Fatalf("expected max_completion_tokens for api.openai.com, got %+v", payloadOfficial)
	}
	if _, ok := payloadOfficial["max_tokens"]; ok {
		t.Fatalf("did not expect max_tokens for api.openai.com, got %+v", payloadOfficial)
	}

	_, _, payloadRelay, err := buildProbeRequest(ProbeTarget{
		API:     APIOpenAICompletions,
		BaseURL: "https://relay.example.com/v1",
		Model:   "gpt-5",
		APIKey:  "sk-test",
	})
	if err != nil {
		t.Fatalf("buildProbeRequest relay: %v", err)
	}
	if _, ok := payloadRelay["max_tokens"]; !ok {
		t.Fatalf("expected max_tokens for third-party relay, got %+v", payloadRelay)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestRemediation_GeminiThoughtsTokensAndCaseInsensitiveModelsPrefix(t *testing.T) {
	call, ok := parseProbeResponse(ProbeTarget{API: APIGoogleGenAI, Model: "gemini"}, map[string]any{
		"candidates": []any{map[string]any{"content": map[string]any{}}},
		"usageMetadata": map[string]any{
			"promptTokenCount":        float64(100),
			"cachedContentTokenCount": float64(45),
			"candidatesTokenCount":    float64(25),
			"thoughtsTokenCount":      float64(75),
		},
	})
	if !ok || call.InputTokens != 100 || call.OutputTokens != 100 || call.CachedInputTokens != 45 || call.Model != "gemini" {
		t.Fatalf("expected in=100 cached=45 out=100 (25+75), got ok=%v usage=%+v", ok, call)
	}

	items := parseRawModelsPayload(APIGoogleGenAI, map[string]any{
		"models": []any{
			map[string]any{"name": "MODELS/gemini-2.5-pro", "supportedGenerationMethods": []any{"generateContent"}},
			map[string]any{"name": "Models/gemini-2.5-flash", "supportedGenerationMethods": []any{"generateContent"}},
		},
	})
	if len(items) != 2 || items[0].ID != "gemini-2.5-pro" || items[1].ID != "gemini-2.5-flash" {
		t.Fatalf("case-insensitive models/ strip failed: %+v", items)
	}
}

func TestRemediation_TransportTimeoutAndDialPrivateIPRedaction(t *testing.T) {
	errTimeout := classifyProbeTransportError(fakeTimeoutErr{}, "")
	se, ok := IsStatusError(errTimeout)
	if !ok || se.Status != http.StatusBadGateway || !strings.Contains(se.Message, "超时") {
		t.Fatalf("expected timeout classification for net.Error Timeout(), got %v", errTimeout)
	}

	opErr := &net.OpError{
		Op:   "dial",
		Net:  "tcp",
		Addr: &net.TCPAddr{IP: net.ParseIP("10.0.12.34"), Port: 11434},
		Err:  errors.New("connection refused"),
	}
	errDial := classifyProbeTransportError(opErr, "")
	if strings.Contains(errDial.Error(), "10.0.12.34") || strings.Contains(errDial.Error(), "11434") {
		t.Fatalf("dial error leaked private IP:port: %s", errDial.Error())
	}
}

func TestRemediation_CatalogStoreNilStorageVersionAndPresetDNS502(t *testing.T) {
	// 1. PersistSnapshot with nil storage MUST return 503, never silently succeed
	nilStore := NewCatalogStore(nil, nil, netguard.Options{})
	err := nilStore.PersistSnapshot(context.Background(), &ModelCatalogSnapshot{Source: SourceCustom})
	se, ok := IsStatusError(err)
	if !ok || se.Status != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when persisting with nil store, got %v", err)
	}

	// 2. Preset source DNS error returns 502 (not 400)
	dnsFailStore := NewCatalogStore(nil, nil, netguard.Options{
		LookupIP: func(_ context.Context, _ string) ([]netip.Addr, error) {
			return nil, errors.New("no such host")
		},
	})
	_, err = dnsFailStore.FetchRemoteCatalog(context.Background(), SourceModelsDev, "")
	se, ok = IsStatusError(err)
	if !ok || se.Status != http.StatusBadGateway {
		t.Fatalf("expected 502 for preset source DNS failure, got %v", err)
	}

	// 3. Monotonic version prevents slow LoadSnapshot from overwriting newer PersistSnapshot
	blk := &blockingReadStore{
		started: make(chan struct{}, 1),
		release: make(chan struct{}),
		data:    []byte(`{"source":"models_dev","sourceUrl":"https://models.dev/api.json","updatedAt":"2026-01-01T00:00:00.000Z","modelCount":1,"fallbackUsed":false,"entries":[{"id":"old-model","name":"Old","provider":"openai","inputCost":1,"outputCost":2,"source":"models.dev"}]}`),
	}
	cs := NewCatalogStore(blk, func() time.Time { return time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC) }, netguard.Options{})
	done := make(chan *ModelCatalogSnapshot, 1)
	go func() {
		done <- cs.LoadSnapshot(context.Background())
	}()
	<-blk.started

	newer := &ModelCatalogSnapshot{
		Source:     SourceCustom,
		SourceURL:  "https://example.com/new.json",
		UpdatedAt:  "2026-04-01T00:00:00.000Z",
		ModelCount: 1,
		Entries:    []ModelCatalogEntry{{ID: "new-model", Provider: "openai", InputCost: 3, OutputCost: 6, Source: "custom"}},
	}
	if err := cs.PersistSnapshot(context.Background(), newer); err != nil {
		t.Fatalf("PersistSnapshot: %v", err)
	}
	close(blk.release)
	got := <-done
	if len(got.Entries) != 1 || got.Entries[0].ID != "new-model" {
		t.Fatalf("expected newer persisted snapshot to win over slow LoadSnapshot, got %+v", got)
	}
}

func TestRemediation_ParsePositiveIntBoundsAndDeterministicMapParsing(t *testing.T) {
	if got := parsePositiveInt(1e20); got != nil {
		t.Fatalf("expected 1e20 to return nil, got %d", *got)
	}
	if got := parsePositiveInt(0.5); got != nil {
		t.Fatalf("expected 0.5 (<1) to return nil, got %d", *got)
	}
	if got := parsePositiveInt(128000.0); got == nil || *got != 128000 {
		t.Fatalf("expected 128000, got %v", got)
	}

	raw := map[string]any{
		"zeta": map[string]any{
			"models": map[string]any{
				"m-z": map[string]any{"cost": map[string]any{"input": 1.0, "output": 2.0}},
				"m-a": map[string]any{"cost": map[string]any{"input": 3.0, "output": 4.0}},
			},
		},
		"alpha": map[string]any{
			"models": map[string]any{
				"m-2": map[string]any{"cost": map[string]any{"input": 5.0, "output": 6.0}},
				"m-1": map[string]any{"cost": map[string]any{"input": 7.0, "output": 8.0}},
			},
		},
	}
	wantOrder := []string{"alpha::m-1", "alpha::m-2", "zeta::m-a", "zeta::m-z"}
	for i := 0; i < 30; i++ {
		entries := ParsePricingCatalogJSON(raw, "models.dev")
		if len(entries) != len(wantOrder) {
			t.Fatalf("unexpected len %d", len(entries))
		}
		for idx, want := range wantOrder {
			if got := entries[idx].Provider + "::" + entries[idx].ID; got != want {
				t.Fatalf("non-deterministic parse at run %d idx %d: got %s want %s", i, idx, got, want)
			}
		}
	}
}
