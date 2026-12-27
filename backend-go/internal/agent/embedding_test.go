package agent

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGeminiEmbeddingPathEscapeAlwaysApplied(t *testing.T) {
	for _, modelName := range []string{
		"models/../../v1/admin/action?debug=1#frag",
		"MODELS/../../v1/admin/action?debug=1",
		"text-embedding-004/../../evil?x=1",
	} {
		var gotEscapedPath, gotRawQuery string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotEscapedPath = r.URL.EscapedPath()
			gotRawQuery = r.URL.RawQuery
			vals := make([]float64, EmbeddingDim)
			vals[0] = 1
			_ = json.NewEncoder(w).Encode(map[string]any{
				"embedding": map[string]any{"values": vals},
			})
		}))
		cfg := &ModelConfig{
			BaseURL:        srv.URL + "/v1beta",
			EmbeddingModel: modelName,
			APIKey:         "test-key",
		}
		_, err := embedGemini(context.Background(), srv.Client(), *cfg, "hello")
		srv.Close()
		if err != nil {
			t.Fatalf("callGeminiEmbedding(%q) err=%v", modelName, err)
		}
		if gotRawQuery != "" {
			t.Fatalf("query injection leaked for %q: rawQuery=%q", modelName, gotRawQuery)
		}
		if !strings.Contains(gotEscapedPath, "/v1beta/models/") || strings.Contains(gotEscapedPath, "/admin/") {
			t.Fatalf("path traversal not escaped for %q: escapedPath=%q", modelName, gotEscapedPath)
		}
	}
}

func TestStrictEmbedding(t *testing.T) {
	var values embeddingValues
	if json.Unmarshal([]byte("[1,null]"), &values) == nil {
		t.Fatal("accepted null vector component")
	}
	vec := make([]float64, EmbeddingDim)
	for _, bad := range []float64{0, math.NaN(), math.Inf(1)} {
		vec[1] = bad
		if _, err := AlignEmbeddingTo1536(vec); err == nil {
			t.Fatal("accepted invalid vector")
		}
	}
	vec[1] = 1
	for _, bad := range [][]float64{vec[:64], append(vec, 1)} {
		if _, err := AlignEmbeddingTo1536(bad); err == nil {
			t.Fatal("accepted wrong dimension")
		}
	}
	for _, pair := range [][2]string{{"x-2", "2-x"}, {"a/b", "b/a"}, {"x²", "x\\sup{2}"}, {"x2", "x²"}} {
		a, b := LocalTextEmbedding1536(pair[0]), LocalTextEmbedding1536(pair[1])
		var similarity float32
		for i := range a {
			similarity += a[i] * b[i]
		}
		if similarity >= 0.98 {
			t.Fatal(pair, similarity)
		}
	}
}

func TestCanonicalSearchScripts(t *testing.T) {
	for _, forms := range [][]string{
		{"x²", "x^2", "x^{2}"}, {"x₂", "x_2", "x_{2}"},
		{"x⁻²", "x^{-2}"}, {"aₙ²", "a_n^2", "a_{n}^{2}"}, {"a\\_2", "a\\_2"},
	} {
		want := forms[len(forms)-1]
		ref := LocalTextEmbedding1536(want)
		for _, form := range forms {
			if got := NormalizeLatexForSearch(form, nil); got != want {
				t.Errorf("normalized %q = %q, want %q", form, got, want)
			}
			var cosine float32
			for i, v := range LocalTextEmbedding1536(form) {
				cosine += v * ref[i]
			}
			if cosine < 0.9999 {
				t.Errorf("%q and %q similarity = %f", form, want, cosine)
			}
		}
	}
}

func TestCompatibleEmbeddingModelRevisions(t *testing.T) {
	for _, name := range []string{" encoder ", "models/encoder", " models/encoder-2026-01-01 ", "encoder-20260101", "encoder-v1.2", "encoder:v2"} {
		if !matchesEmbeddingModel("encoder", name) {
			t.Errorf("rejected %q", name)
		}
	}
	for _, name := range []string{"", "models/", "encoder-small", "another-encoder", "encoder-3", "encoder-v2-extra"} {
		if matchesEmbeddingModel("encoder", name) {
			t.Errorf("accepted %q", name)
		}
	}
	if matchesEmbeddingModel("encoder-v1", "encoder-v2") || matchesEmbeddingModel("encoder-v1", "encoder-v1-v2") {
		t.Fatal("merged pinned revisions")
	}
}
