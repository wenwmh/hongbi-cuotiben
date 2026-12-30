package extract

import (
	"strings"
	"testing"
)

// @regression HB-REG-REAL-E2E-20261229
func TestTaxonomyPrompt(t *testing.T) {
	paths := make([][]string, 151)
	for i := range paths {
		paths[i] = []string{"数学", "直角三角形", "勾股定理"}
	}
	paths[150] = []string{"数学", "低频"}
	prompt := topicInstruction + topicVocabulary(paths)
	if strings.Count(prompt, `["数学","直角三角形","勾股定理"]`) != 150 || strings.Contains(prompt, "低频") ||
		!strings.Contains(prompt, "第 1 项是唯一主考点") || !strings.Contains(prompt, "优先原样") || topicVocabulary(nil) != "" {
		t.Fatal("controlled vocabulary or primary order missing")
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestTaxonomyPromptCleansPaths(t *testing.T) {
	got := topicVocabulary([][]string{
		{"物\x00理", "电\n\x7f\u0085学", "电`\u202e流\u2066\u2028"},
		{"化学", "`\r\n"},
	})
	if !strings.HasSuffix(got, `["物理","电学","电流"]`) || strings.Contains(got, "化学") ||
		!strings.Contains(topicInstruction, "学科考点名") {
		t.Fatal(got)
	}
}
