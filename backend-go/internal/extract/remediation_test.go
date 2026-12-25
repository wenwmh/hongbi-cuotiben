package extract

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

func TestDocxSecurity_OMMLDepth_CrossEntryBudget_MediaScope(t *testing.T) {
	t.Run("rejects deeply nested OMML > DocxMaxXMLDepth without stack overflow", func(t *testing.T) {
		var b strings.Builder
		b.WriteString(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body><w:p><m:oMath>`)
		for i := 0; i < 80; i++ {
			b.WriteString(`<m:f><m:num>`)
		}
		b.WriteString(`<m:r><m:t>1</m:t></m:r>`)
		for i := 0; i < 80; i++ {
			b.WriteString(`</m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f>`)
		}
		b.WriteString(`</m:oMath></w:p></w:body></w:document>`)

		raw := buildTestDocx(t, map[string][]byte{"word/document.xml": []byte(b.String())})
		if _, err := ParseDocxNative(raw); err == nil {
			t.Fatal("expected deeply nested OMML to be rejected")
		}
	})

	t.Run("rejects sub-1MB high-ratio ZIP bomb (>64KB threshold)", func(t *testing.T) {
		// 200 KiB of zeros compresses to < 300 bytes (> 600x ratio, < 1 MB legacy threshold).
		raw := buildTestDocx(t, map[string][]byte{
			"word/document.xml": bytes.Repeat([]byte("A"), 200_000),
		})
		if _, err := ParseDocxNative(raw); err == nil {
			t.Fatal("expected sub-1MB high-ratio zip bomb to be rejected")
		}
	})

	t.Run("rejects multi-entry zip bomb exceeding 32 MiB cross-entry inflate budget", func(t *testing.T) {
		// Create 45 incompressible-ish media entries of 900 KiB each (~40.5 MiB total > 32 MiB)
		// using Store method (ratio=1) inside a test zip, Wait: total raw zip must be <= 15 MB.
		// So use 100x compressible pattern (ratio 100 <= 200, passes per-entry ratio check,
		// 45 * 900 KiB = 40.5 MiB > 32 MiB cross-entry budget!).
		pattern := make([]byte, 900_000)
		// Repeat a 9KB pseudo-random block 100 times -> ~100x compression ratio (<= 200).
		seed := uint32(123456789)
		block := make([]byte, 9_000)
		for i := range block {
			seed = seed*1664525 + 1013904223
			block[i] = byte(seed >> 24)
		}
		for off := 0; off < len(pattern); off += len(block) {
			copy(pattern[off:], block)
		}

		var docB, relB strings.Builder
		docB.WriteString(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body><w:p>`)
		relB.WriteString(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`)
		entries := make(map[string][]byte, 48)
		for i := 1; i <= 45; i++ {
			rid := fmt.Sprintf("rId%d", i)
			fname := fmt.Sprintf("media/fake%d.png", i)
			docB.WriteString(fmt.Sprintf(`<w:drawing><a:blip r:embed="%s"/></w:drawing>`, rid))
			relB.WriteString(fmt.Sprintf(`<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="%s"/>`, rid, fname))
			entries["word/"+fname] = pattern
		}
		docB.WriteString(`</w:p></w:body></w:document>`)
		relB.WriteString(`</Relationships>`)
		entries["word/document.xml"] = []byte(docB.String())
		entries["word/_rels/document.xml.rels"] = []byte(relB.String())

		raw := buildTestDocx(t, entries)
		if len(raw) > DocxMaxBytes {
			t.Fatalf("test fixture too large: %d", len(raw))
		}
		if _, err := ParseDocxNative(raw); err == nil {
			t.Fatal("expected cross-entry 32 MiB inflate budget to reject multi-entry zip bomb")
		}
	})

	t.Run("ignores non-word/media/ relationship targets", func(t *testing.T) {
		docXML := `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body><w:p><w:r><w:t>hello</w:t></w:r><w:drawing><a:blip r:embed="rIdBad"/></w:drawing></w:p></w:body></w:document>`
		relsXML := `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdBad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="document.xml"/></Relationships>`
		raw := buildTestDocx(t, map[string][]byte{
			"word/document.xml":            []byte(docXML),
			"word/_rels/document.xml.rels": []byte(relsXML),
		})
		res, err := ParseDocxNative(raw)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Stats.ImageCount != 0 || res.Stats.SkippedUnsupportedImages != 0 {
			t.Fatalf("non-word/media target must be ignored without attempting decode: %+v", res.Stats)
		}
	})

	t.Run("limitedBufferWriter stops runaway PNG encode", func(t *testing.T) {
		var buf bytes.Buffer
		lw := &limitedBufferWriter{buf: &buf, limit: 16}
		if _, err := lw.Write(make([]byte, 32)); err == nil {
			t.Fatal("expected limitedBufferWriter to reject oversized write")
		}
	})

	_ = zip.Store
}

func TestZodStrictNormalizationAndProviderStatusMapping(t *testing.T) {
	// Verify rubric unknown keys dropped, missing/dup IDs fixed, capped at 30.
	rawRubric := []map[string]any{
		{"step": "第一步", "score": 3, "extraUnknown": "bad"},
		{"id": "step_1", "step": "重复ID步骤", "points": 2.5, "rule": "ok", "badKey": 123},
		{"id": "bad id!", "step": "非法字符ID", "points": -5},
		{"step": "   "}, // empty step dropped
	}
	normR := normalizeRubric(rawRubric)
	if len(normR) != 3 {
		t.Fatalf("expected 3 normalized rubric items, got %d: %+v", len(normR), normR)
	}
	idRe := regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	seen := map[string]bool{}
	for _, it := range normR {
		if len(it) != 4 {
			t.Fatalf("strictObject rubric must have exactly 4 keys, got %+v", it)
		}
		id := it["id"].(string)
		if !idRe.MatchString(id) || seen[id] {
			t.Fatalf("invalid or duplicate rubric id %q", id)
		}
		seen[id] = true
		if it["points"].(float64) < 0 {
			t.Fatalf("negative points must be clamped to 0: %+v", it)
		}
	}

	// Verify parts: duplicate partNo, invalid ID, empty stemLatex normalized cleanly.
	rawParts := []figures.QuestionPart{
		{ID: "bad id", PartNo: "(1)", StemLatex: "", Rubric: json.RawMessage(`[{"step":"s1","points":2,"unknown":true}]`)},
		{ID: "part_1", PartNo: "（1）", StemLatex: "第二小问"},
	}
	normP := normalizeQuestionPartsSlice(rawParts)
	if len(normP) != 2 || normP[0].StemLatex == "" || normP[0].ID == normP[1].ID || NormalizeQuestionNo(normP[0].PartNo) == NormalizeQuestionNo(normP[1].PartNo) {
		t.Fatalf("parts normalization failed: %+v", normP)
	}
	if strings.Contains(string(normP[0].Rubric), "unknown") {
		t.Fatalf("part rubric leaked unknown key: %s", string(normP[0].Rubric))
	}

	// Verify diagramSpec > 32_000 bytes is dropped.
	hugeSpec := map[string]any{"blob": strings.Repeat("x", 33_000)}
	if clampDiagramSpec(hugeSpec) != nil {
		t.Fatal("oversized diagramSpec must be clamped to nil")
	}

	// Verify ProviderError HTTP status mapping.
	cases := []struct {
		pe   *agent.ProviderError
		want int
	}{
		{&agent.ProviderError{Status: 429, Category: "rate_limit", Message: "limited"}, http.StatusTooManyRequests},
		{&agent.ProviderError{Status: 400, LocalConfig: true, Message: "bad cfg"}, http.StatusBadRequest},
		{&agent.ProviderError{Status: 504, Category: "timeout", Message: "slow"}, http.StatusGatewayTimeout},
		{&agent.ProviderError{Status: 401, Category: "auth", Message: "auth"}, http.StatusBadGateway},
	}
	for _, tc := range cases {
		mapped := mapProviderErrorToStatus(tc.pe)
		se, ok := mapped.(*assets.StatusError)
		if !ok || se.Status != tc.want || se.Message != tc.pe.Message {
			t.Fatalf("expected status %d msg %q, got %+v", tc.want, tc.pe.Message, mapped)
		}
	}

	// Verify splitDocxTextIntoChunks splits cleanly along question boundaries.
	var longDoc strings.Builder
	for i := 1; i <= 20; i++ {
		longDoc.WriteString(fmt.Sprintf("%d. %s\n", i, strings.Repeat("数", 200)))
	}
	chunks := splitDocxTextIntoChunks(longDoc.String(), 1000)
	if len(chunks) < 4 {
		t.Fatalf("expected >=4 chunks for 4000-rune doc with maxChars=1000, got %d", len(chunks))
	}
}
