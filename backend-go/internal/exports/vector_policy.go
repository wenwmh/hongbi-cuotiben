package exports

import (
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

// Assembly reuses the question row, so math panels must be free of crop
// keys even when a valid SVG is present.
func (q ExportQuestion) AssemblyVectorProblem() string {
	return q.checkVectors(true)
}

func (q ExportQuestion) vectorProblem() string {
	return q.checkVectors(false)
}

type vectorPanel struct {
	key, svg, tikz string
}

func (v vectorPanel) supplied() bool {
	return strings.TrimSpace(v.key) != "" || strings.TrimSpace(v.svg) != "" || strings.TrimSpace(v.tikz) != ""
}

func (v vectorPanel) usable(assembly bool) bool {
	if assembly && strings.TrimSpace(v.key) != "" {
		return false
	}
	return SanitizeSVG(v.svg) != "" || (!assembly && SanitizeTikZBlock(v.tikz) != "")
}

func checkVectorOptions(opts []StructuredOption, layout string, assembly bool) (bool, string) {
	anyVector := false
	for _, o := range opts {
		panel := vectorPanel{ptrStr(o.FigureImageKey), ptrStr(o.FigureSVG), ptrStr(o.FigureTikZ)}
		if layout == "in_stem_figure" {
			if assembly && strings.TrimSpace(panel.key) != "" {
				return false, "内嵌选项仍有原卷裁片"
			}
			continue
		}
		if !panel.supplied() && strings.TrimSpace(o.ContentLatex) != "" {
			continue
		}
		if !panel.usable(assembly) {
			return false, "选项 " + o.Key + " 缺少矢量图"
		}
		anyVector = true
	}
	return anyVector, ""
}

// ApplyPoolStatus checks only bitmaps that a reader could actually display.
// A candidate with just text or vector-only media has no bitmap to approve.
func (q *ExportQuestion) ApplyPoolStatus(status string) {
	hasKey := func(key string) bool { return strings.TrimSpace(key) != "" }
	q.FigurePending = q.FigurePending || status == "incomplete" || status != "verified" && q.bitmapProblem(hasKey) != ""
}

func (q ExportQuestion) bitmapProblem(rejected func(string) bool) string {
	if IsMathVectorKind(q.FigureKind) {
		return ""
	}
	for _, part := range q.Parts {
		if IsMathVectorKind(part.FigureKind) {
			continue
		}
		if problem := bitmapProblem(ptrStr(part.FigureImageKey), part.StructuredOptions, rejected); problem != "" {
			return "小问 " + part.PartNo + " " + problem
		}
	}
	return bitmapProblem(q.FigureImageKey, q.StructuredOptions, rejected)
}

func bitmapProblem(key string, options []StructuredOption, rejected func(string) bool) string {
	if rejected(key) {
		return "配图待审核"
	}
	for _, option := range options {
		if rejected(ptrStr(option.FigureImageKey)) {
			return "选项 " + option.Key + " 配图待审核"
		}
	}
	return ""
}

func (q ExportQuestion) checkPartVectors(vectorOnly, assembly bool) (bool, string) {
	hasChildVector := false
	for _, part := range q.Parts {
		if !vectorOnly && !IsMathVectorKind(part.FigureKind) {
			continue
		}
		hasOptions, problem := checkVectorOptions(part.StructuredOptions, part.OptionLayout, assembly)
		if problem != "" {
			return false, problem
		}
		panel := vectorPanel{ptrStr(part.FigureImageKey), ptrStr(part.FigureSVG), ptrStr(part.FigureTikZ)}
		required := panel.supplied() || part.OptionLayout == "in_stem_figure" || figurepolicy.RequiresPartVector(part.FigureKind, hasOptions)
		if required && !panel.usable(assembly) {
			return false, "小问缺少矢量图"
		}
		hasChildVector = hasChildVector || required || hasOptions
	}
	return hasChildVector, ""
}

func (q ExportQuestion) checkVectors(assembly bool) string {
	if q.FigurePending {
		return "题目内容或矢量配图缺失，待审"
	}
	vectorOnly := IsMathVectorKind(q.FigureKind)
	hasChildVector, problem := q.checkPartVectors(vectorOnly, assembly)
	if problem != "" {
		return problem
	}
	if !vectorOnly {
		return q.bitmapProblem(history.UnreviewedBitmap)
	}
	hasOptions, problem := checkVectorOptions(q.StructuredOptions, q.OptionLayout, assembly)
	if problem != "" {
		return problem
	}
	stem := vectorPanel{q.FigureImageKey, q.FigureSVG, q.FigureTikZ}
	required := stem.supplied() || q.OptionLayout == "in_stem_figure" || q.HasDiagramSpec ||
		figurepolicy.RequiresStemVector(q.StemLatex, hasOptions || hasChildVector)
	if required && !stem.usable(assembly) {
		return "题干缺少矢量图"
	}
	return ""
}
