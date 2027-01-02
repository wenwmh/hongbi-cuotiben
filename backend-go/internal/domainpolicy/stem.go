// Package domainpolicy centralizes Hongbi Cuotiben's pure domain trust,
// placeholder-stem, settled-grading-result, and server-driven capability rules.
package domainpolicy

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

var (
	reBarePlaceholderStem = regexp.MustCompile(`^第\s*[^\s]{1,32}\s*题$`)

	placeholderStemMarkers = []string{
		"（Word 试卷内容）",
		"(Word 试卷内容)",
		"自由直批占位",
		"纯答题卡占位",
		"可在试卷校对台补全原题干",
		"待补充原题干",
		"题干待补全",
		"待补全",
	}
)

type partStemField struct {
	PartNo    string  `json:"partNo"`
	Label     string  `json:"label"`
	StemLatex *string `json:"stemLatex"`
}

// IsPlaceholderStem reports whether a question or sub-question stem is empty,
// equal only to its display question number, or matches any known placeholder stub.
func IsPlaceholderStem(stem, displayNo string) bool {
	s := strings.TrimSpace(stem)
	if s == "" {
		return true
	}
	if n := strings.TrimSpace(displayNo); n != "" {
		if s == n || s == "第 "+n+" 题" || s == "第"+n+"题" {
			return true
		}
		if bareNo := qno.DisplayBareNo(n); bareNo != "" && qno.DisplayBareNo(s) == bareNo {
			return true
		}
	}
	if reBarePlaceholderStem.MatchString(s) {
		return true
	}
	for _, marker := range placeholderStemMarkers {
		if strings.Contains(s, marker) {
			return true
		}
	}
	return false
}

// HasPlaceholderStem checks both the top-level stem and any composite parts[*].stemLatex
// in partsJSON for empty or placeholder content.
func HasPlaceholderStem(stem, displayNo string, partsJSON []byte) bool {
	if IsPlaceholderStem(stem, displayNo) {
		return true
	}
	trimmed := bytes.TrimSpace(partsJSON)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("[]")) {
		return false
	}
	var parts []partStemField
	if err := json.Unmarshal(trimmed, &parts); err != nil {
		return false
	}
	for _, p := range parts {
		partNo := strings.TrimSpace(p.PartNo)
		if partNo == "" {
			partNo = strings.TrimSpace(p.Label)
		}
		partStem := ""
		if p.StemLatex != nil {
			partStem = *p.StemLatex
		}
		if IsPlaceholderStem(partStem, partNo) {
			return true
		}
	}
	return false
}
