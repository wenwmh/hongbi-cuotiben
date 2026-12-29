package extract

import (
	"slices"
	"strings"
	"testing"
)

// @regression HB-REG-REAL-E2E-20261229
func TestPaperOrderKeepsModuleResetsAndOverlappingPage(t *testing.T) {
	one, two, four, five := 1, 2, 4, 5
	pages := make([][]ExtractedQuestionRow, 6)
	addPaperWindow(pages, 1, []ExtractedQuestionRow{
		{No: "1", StemPage: &one, StemLatex: "基础甲"},
		{No: "1", StemPage: &two, StemLatex: "变式甲"},
		{No: "2", StemPage: &one, StemLatex: "基础乙"},
		{No: "3", StemPage: &one, StemLatex: "基础丙"},
		{No: "2", StemPage: &two, StemLatex: "变式乙"},
		{No: "1", StemPage: &four, StemLatex: "深水区"},
		{No: "1", StemPage: &four, StemLatex: "附加题"},
	})
	addPaperWindow(pages, 4, []ExtractedQuestionRow{
		{No: "1", StemPage: &four, StemLatex: "深水区", AnswerLatex: "42", AnswerSource: "official"},
		{No: "1", StemPage: &four, StemLatex: "附加题"},
		{No: "1", StemPage: &four, StemLatex: "拓展题"},
		{No: "1", StemPage: &five, StemLatex: "拓展题"},
		{No: "M2-1", StemPage: &five, StemLatex: "原有编号"},
	})
	rows := assemblePaperRows(pages)
	var nos, stems []string
	for _, row := range rows {
		nos = append(nos, row.No)
		stems = append(stems, row.StemLatex)
	}
	if !slices.Equal(nos, []string{"1", "2", "3", "M3-1", "M2-2", "M4-1", "M5-1", "M6-1", "M7-1", "M2-1"}) ||
		!slices.Equal(stems, []string{"基础甲", "基础乙", "基础丙", "变式甲", "变式乙", "深水区", "附加题", "拓展题", "拓展题", "原有编号"}) ||
		rows[5].AnswerLatex != "42" {
		t.Fatalf("unexpected rows %v %v", nos, stems)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestPaperOrderMergesOnlyExplicitAdjacentContinuation(t *testing.T) {
	pages := make([][]ExtractedQuestionRow, 5)
	long := strings.Repeat("甲", 64)
	for i, stem := range []string{"已知三角形，", "（接上页）求面积。", "另一模块", "末题"} {
		page := i + 1
		addPaperWindow(pages, page, []ExtractedQuestionRow{{No: long, StemPage: &page, StemLatex: stem}})
	}
	rows := assemblePaperRows(pages)
	if len(rows) != 3 || rows[0].StemLatex != "已知三角形，\n求面积。" ||
		*rows[0].StemPage != 1 || rows[1].No == rows[2].No || len([]rune(rows[1].No)) > 64 {
		t.Fatalf("unexpected continuation or collision: %+v", rows)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestPaperOrderDistinctLabelsForGradeAndStorage(t *testing.T) {
	rows := assemblePaperRows([][]ExtractedQuestionRow{{
		{No: "1"}, {No: "2"}, {No: "3"}, {No: "1"}, {No: "2"}, {No: "1"}, {No: "①"}, {No: "（1）"},
	}})
	var got []string
	for _, row := range rows {
		got = append(got, row.No)
	}
	if !slices.Equal(got, []string{"1", "2", "3", "M2-1", "M2-2", "M3-1", "M4-①", "（1）"}) {
		t.Fatalf("unexpected labels: %v", got)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestPaperOrderOverlapHandlesOCRAndInferredPages(t *testing.T) {
	four, five := 4, 5
	pages := make([][]ExtractedQuestionRow, 8)
	addPaperWindow(pages, 1, []ExtractedQuestionRow{
		{No: "1", StemPage: &four, StemLatex: "选出正确的一项"},
		{No: "2", StemPage: &four, StemLatex: "已知直线经过点A、B，求斜率"},
		{No: "2", StemPage: &four, StemLatex: "求圆的面积"},
		{No: "3", StemLatex: "判断三角形的形状"},
		{No: "4", StemPage: &four, StemLatex: "若函数 f(x)"},
	})
	addPaperWindow(pages, 4, []ExtractedQuestionRow{
		{No: "１", StemPage: &four, StemLatex: "下列选项正确的是", AnswerLatex: "D", AnswerSource: "official"},
		{No: "2", StemPage: &four, StemLatex: "已知直线经过点A、B，求其斜率"},
		{No: "2", StemPage: &four, StemLatex: "求圆的面积和周长"},
		{No: "2", StemPage: &four, StemLatex: "另一模块的独立题"},
		{No: "3", StemPage: &four, StemLatex: "判断三角形的形状"},
		{No: "4", StemLatex: "若函数 $f(x)$ 单调，证明以下结论"},
		{No: "4", StemPage: &five, StemLatex: "不同模块"},
	})
	rows := assemblePaperRows(pages)
	if len(rows) != 7 || rows[0].AnswerLatex != "D" || rows[1].No != "2" ||
		rows[2].StemLatex != "求圆的面积和周长" || rows[3].No != "M3-2" ||
		rows[4].StemPage == nil || *rows[4].StemPage != four ||
		!strings.Contains(rows[5].StemLatex, "证明") || rows[6].No != "M2-4" {
		t.Fatalf("overlap lost or duplicated a slot: %+v", rows)
	}
}
