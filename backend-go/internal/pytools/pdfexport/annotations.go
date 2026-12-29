// Package pdfexport keeps the teacher and returned-student PDF projections identical.
package pdfexport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

func CachePrefix(id, mode string) string {
	return "exports/" + id + "/" + mode + "-v2-"
}

type Source struct {
	Key  string `json:"key"`
	Mime string `json:"mime"`
}

// Auto-sort rewrites only all-image uploads. PageIndex is 1-based in grading
// order. SourceFileIndex is the unchanged 0-based position in source_files.
func Sources(ctx context.Context, db sqlcgen.DBTX, id string, set *string, raw []byte) ([]Source, error) {
	var files []Source
	if err := json.Unmarshal(raw, &files); err != nil {
		return nil, err
	}
	if len(files) < 2 {
		return files, nil
	}
	for _, file := range files {
		if !strings.HasPrefix(file.Mime, "image/") {
			return files, nil
		}
	}
	setID := id
	if set != nil && *set != "" {
		setID = *set
	}
	pages, err := sqlcgen.New(db).ListDocumentPagesByOwnerSet(ctx, sqlcgen.ListDocumentPagesByOwnerSetParams{
		OwnerType: "submission", OwnerID: id, PageSetID: setID,
	})
	if err != nil || len(pages) == 0 {
		return files, err
	}
	invalid := errors.New("答卷页序记录不完整，请重新生成页图")
	if len(pages) != len(files) {
		return nil, invalid
	}
	ordered := make([]Source, len(files))
	seen := make([]bool, len(files))
	for i, page := range pages {
		idx := int(page.SourceFileIndex)
		if int(page.PageIndex) != i+1 || page.SourcePageNo != 1 || idx < 0 || idx >= len(files) || seen[idx] {
			return nil, invalid
		}
		seen[idx] = true
		ordered[i] = files[idx]
	}
	return ordered, nil
}

func Mastery(verdict string) string {
	switch verdict {
	case "correct":
		return "已掌握"
	case "partial":
		return "部分掌握"
	case "wrong":
		return "未掌握"
	case "blank":
		return "未作答"
	default:
		return "待核对"
	}
}

type Sheet struct {
	byPage  map[int][]pytools.PDFAnnotation
	correct int
	total   int
	scored  bool
}

func (s Sheet) Header(maxScore *float64, scores string) string {
	if (maxScore != nil && *maxScore == 0) || (maxScore == nil && s.total > 0 && !s.scored) {
		return fmt.Sprintf("已掌握 %d 题，共 %d 题", s.correct, s.total)
	}
	return scores
}

type Result struct {
	Page     int32
	Pages    []byte
	AnchorY  *float64
	Verdict  string
	MaxScore float64
	Parts    []byte
	Text     string
}

func short(s string, limit int) string {
	runes := []rune(strings.Join(strings.Fields(s), " "))
	if len(runes) > limit {
		return string(runes[:limit-1]) + "…"
	}
	return string(runes)
}

func PartSummary(part grader.GradedPartResult, index int, detailed bool) string {
	label := short(part.PartNo, 32)
	if label == "" {
		label = strconv.Itoa(index + 1)
	}
	if _, err := strconv.Atoi(label); err == nil {
		label = "(" + label + ")"
	}
	summary := label + " " + Mastery(part.Verdict)
	if part.MaxScore > 0 {
		score := "待核"
		if part.Score != nil {
			score = strconv.FormatFloat(*part.Score, 'f', -1, 64)
		}
		summary += " " + score + "/" + strconv.FormatFloat(part.MaxScore, 'f', -1, 64)
	}
	if detailed {
		comment, _, _ := strings.Cut(part.Comment, "。")
		if comment = short(comment, 28); comment != "" {
			summary += " " + comment
		}
	}
	return summary
}

func (r Result) annotation(mode string) string {
	text := r.Text
	if r.MaxScore == 0 {
		head, details, hasDetails := strings.Cut(text, "｜")
		title := head
		if idx := strings.LastIndex(head, "："); idx >= 0 {
			title = head[:idx]
		}
		text = title + "：" + Mastery(r.Verdict)
		if hasDetails {
			text += "｜" + details
		}
	}
	var parts []grader.GradedPartResult
	if json.Unmarshal(r.Parts, &parts) != nil {
		var wrapped struct{ Parts []grader.GradedPartResult }
		if json.Unmarshal(r.Parts, &wrapped) != nil {
			return text
		}
		parts = wrapped.Parts
	}
	for i, part := range parts {
		text += "；" + PartSummary(part, i, mode == "detailed")
	}
	return text
}

// Index once by logical page. Page-local coordinates apply only to the
// primary page. Continuations use the margin, never another sheet's anchor.
func (s *Sheet) Add(r Result, mode string, unlocated bool) {
	s.total++
	if r.Verdict == "correct" {
		s.correct++
	}
	s.scored = s.scored || r.MaxScore > 0
	if unlocated {
		return
	}
	var pages []int
	if json.Unmarshal(r.Pages, &pages) != nil || len(pages) == 0 {
		return
	}
	if s.byPage == nil {
		s.byPage = make(map[int][]pytools.PDFAnnotation)
	}
	text := r.annotation(mode)
	seen := make(map[int]bool)
	for _, page := range pages {
		if page <= 0 || seen[page] {
			continue
		}
		seen[page] = true
		mark := pytools.PDFAnnotation{Text: text}
		if page == int(r.Page) {
			mark.AnchorY = r.AnchorY
		}
		s.byPage[page] = append(s.byPage[page], mark)
	}
}

func (s Sheet) Marks(offset, count int) []pytools.PDFAnnotation {
	var marks []pytools.PDFAnnotation
	for page := 1; page <= count; page++ {
		for _, mark := range s.byPage[offset+page] {
			mark.Page = page
			marks = append(marks, mark)
		}
	}
	return marks
}
