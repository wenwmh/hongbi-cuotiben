package extract

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func buildTestDocx(t *testing.T, entries map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := w.Write(content); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func makeSmallPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{R: 250, G: 250, B: 250, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestParseDocxNative_OMMLAndEmbeddedImage(t *testing.T) {
	pngBytes := makeSmallPNG(t, 48, 32)
	docXML := `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>1. 计算 </w:t></w:r>
      <m:oMath>
        <m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f>
        <m:r><w:t>+</w:t></m:r>
        <m:rad><m:e><m:r><m:t>x</m:t></m:r></m:e></m:rad>
      </m:oMath>
      <w:r><w:t> 的值。</w:t></w:r>
      <w:drawing><a:blip r:embed="rIdImg1"/></w:drawing>
    </w:p>
    <w:p><w:r><w:t>A. 1  B. 2  C. 3  D. 4</w:t></w:r></w:p>
    <w:p><w:r><w:t>【答案】B</w:t></w:r></w:p>
  </w:body>
</w:document>`

	relsXML := `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fig1.png"/>
</Relationships>`

	raw := buildTestDocx(t, map[string][]byte{
		"word/document.xml":            []byte(docXML),
		"word/_rels/document.xml.rels": []byte(relsXML),
		"word/media/fig1.png":          pngBytes,
	})

	res, err := ParseDocxNative(raw)
	if err != nil {
		t.Fatalf("ParseDocxNative failed: %v", err)
	}
	if res.Stats.MathCount != 1 || res.Stats.ImageCount != 1 || len(res.Images) != 1 {
		t.Fatalf("unexpected stats: %+v", res.Stats)
	}
	if !strings.Contains(res.Text, `\frac{1}{2}`) || !strings.Contains(res.Text, `\sqrt{x}`) {
		t.Fatalf("expected OMML LaTeX in text, got: %s", res.Text)
	}
	if !strings.Contains(res.Text, "[IMG:img_1]") {
		t.Fatalf("expected [IMG:img_1] placeholder, got: %s", res.Text)
	}
	if res.Images[0].Mime != "image/png" || res.Images[0].Width != 48 || res.Images[0].Height != 32 {
		t.Fatalf("unexpected image metadata: %+v", res.Images[0])
	}

	qs := ParseDocxQuestionsLocally(res.Text, "", []string{"img_1"})
	if len(qs) != 1 || qs[0].Kind != "choice" || len(qs[0].OptionsJson) != 4 || qs[0].FigureImageID != "img_1" || qs[0].AnswerLatex != "B" {
		t.Fatalf("unexpected local parse output: %+v", qs)
	}
}

func TestParseDocxNative_SecurityGuards_XXE_ZipBomb_PathTraversal(t *testing.T) {
	t.Run("rejects XXE / DOCTYPE in document.xml", func(t *testing.T) {
		xxe := `<?xml version="1.0"?>
<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>`
		raw := buildTestDocx(t, map[string][]byte{"word/document.xml": []byte(xxe)})
		if _, err := ParseDocxNative(raw); err == nil {
			t.Fatal("expected XXE/DOCTYPE docx to be rejected")
		}
	})

	t.Run("rejects relationship path traversal escaping word/", func(t *testing.T) {
		docXML := `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>hi</w:t></w:r></w:p></w:body></w:document>`
		relsXML := `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../../etc/passwd"/>
</Relationships>`
		raw := buildTestDocx(t, map[string][]byte{
			"word/document.xml":            []byte(docXML),
			"word/_rels/document.xml.rels": []byte(relsXML),
		})
		if _, err := ParseDocxNative(raw); err == nil {
			t.Fatal("expected relationship path traversal to be rejected")
		}
	})

	t.Run("rejects ZIP bomb high compression ratio", func(t *testing.T) {
		// 2MB of zeros compresses to ~2KB (> 500x ratio, exceeds DocxMaxCompressionRatio=200).
		bomb := bytes.Repeat([]byte("A"), 2_000_000)
		raw := buildTestDocx(t, map[string][]byte{"word/document.xml": bomb})
		if _, err := ParseDocxNative(raw); err == nil {
			t.Fatal("expected ZIP bomb to be rejected")
		}
	})
}

func TestSanitizeSVGAndQueueArgCompatibility(t *testing.T) {
	dirty := `<svg viewBox="0 0 100 100"><script>alert(1)</script><circle cx="50" cy="50" r="20" fill="none" stroke="black" onclick="evil()"/></svg>`
	clean := SanitizeSVG(dirty)
	if !strings.Contains(clean, "<circle") || strings.Contains(clean, "script") || strings.Contains(clean, "onclick") {
		t.Fatalf("SanitizeSVG failed to strip active content: %s", clean)
	}
	if SanitizeSVG(`<!DOCTYPE svg><svg></svg>`) != "" {
		t.Fatal("SanitizeSVG must reject DTD")
	}

	// Cross-track JSON payload compatibility for extract_paper & index_vectors.
	var ep queue.ExtractPaperArgs
	if err := json.Unmarshal([]byte(`{"paper_id":"p1","owner_id":"u1"}`), &ep); err != nil {
		t.Fatal(err)
	}
	if ep.PaperID != "p1" || ep.OwnerID != "u1" || ep.Kind() != "extract_paper" {
		t.Fatalf("unexpected ExtractPaperArgs: %+v", ep)
	}

	var iv1, iv2 queue.IndexVectorsArgs
	if err := json.Unmarshal([]byte(`{"question_ids":["q1","q2"],"paper_id":"p1"}`), &iv1); err != nil {
		t.Fatal(err)
	}
	if len(iv1.QuestionIDs) != 2 || iv1.PaperID != "p1" || iv1.Kind() != "index_vectors" {
		t.Fatalf("unexpected IndexVectorsArgs snake_case: %+v", iv1)
	}
	if err := json.Unmarshal([]byte(`{"questionId":"q9"}`), &iv2); err != nil {
		t.Fatal(err)
	}
	if len(iv2.QuestionIDs) != 1 || iv2.QuestionIDs[0] != "q9" {
		t.Fatalf("unexpected IndexVectorsArgs single questionId: %+v", iv2)
	}
}
