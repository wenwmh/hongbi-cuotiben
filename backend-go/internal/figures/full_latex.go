package figures

import (
	"fmt"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
)

func texText(s string) string {
	r := strings.NewReplacer(
		`\`, `\textbackslash{}`,
		`{`, `\{`,
		`}`, `\}`,
		`#`, `\#`,
		`$`, `\$`,
		`%`, `\%`,
		`&`, `\&`,
		`_`, `\_`,
		`^`, `\^{}`,
		`~`, `\~{}`,
	)
	return r.Replace(s)
}

func formatExportPartNo(partNo string) string {
	trimmed := strings.TrimSpace(partNo)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "(") || strings.HasPrefix(trimmed, "（") {
		return trimmed
	}
	return "(" + trimmed + ")"
}

func formatExportQuestionHeading(no string) string {
	trimmed := strings.TrimSpace(no)
	if trimmed == "" {
		return "题目"
	}
	if strings.HasPrefix(trimmed, "第") {
		return trimmed
	}
	return "第 " + trimmed + " 题"
}

func renderLatexOptions(layout string, structOpts []StructuredOption, fallbackLines []string) []string {
	if layout == "in_stem_figure" {
		return nil
	}
	if len(structOpts) > 0 {
		out := make([]string, 0, len(structOpts))
		for _, o := range structOpts {
			content := strings.TrimSpace(o.ContentLatex)
			if content == "" {
				continue
			}
			out = append(out, fmt.Sprintf(`\par %s. %s`, texText(o.Key), content))
		}
		return out
	}
	out := make([]string, 0, len(fallbackLines))
	for _, line := range fallbackLines {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			out = append(out, `\par `+trimmed)
		}
	}
	return out
}

// RenderPaperFullLatex renders papers.full_latex matching apps/api/src/questions.ts renderPaperFullLatex.
func RenderPaperFullLatex(title string, questions []sqlcgen.ListPaperQuestionsByPaperIDRow) string {
	body := make([]string, 0, len(questions)*3)
	answerEntries := make([]string, 0, len(questions))

	for _, q := range questions {
		parts := parseParts(q.Parts)
		structOpts := parseStructuredOptions(q.StructuredOptions)
		fallbackLines := parseStringSlice(q.OptionsJson)

		stem := strings.TrimSpace(q.StemLatex)
		body = append(body, strings.TrimRight(fmt.Sprintf(`\paragraph{%s} %s`, texText(q.No), stem), " \t"))
		if q.FigureTikz != nil && strings.TrimSpace(*q.FigureTikz) != "" {
			body = append(body, strings.TrimSpace(*q.FigureTikz))
		}
		if q.FigureCaption != nil && strings.TrimSpace(*q.FigureCaption) != "" {
			body = append(body, `\par `+texText(*q.FigureCaption))
		}
		body = append(body, renderLatexOptions(q.OptionLayout, structOpts, fallbackLines)...)

		for _, p := range parts {
			partLabel := formatExportPartNo(p.PartNo)
			scoreTag := ""
			if p.MaxScore > 0 {
				scoreTag = fmt.Sprintf(" [%g分]", p.MaxScore)
			}
			body = append(body, fmt.Sprintf(`\par %s%s %s`, texText(partLabel), scoreTag, p.StemLatex))
			body = append(body, renderLatexOptions(p.OptionLayout, p.StructuredOptions, nil)...)
		}

		heading := formatExportQuestionHeading(q.No)
		parentAns := strings.TrimSpace(q.AnswerLatex)
		parentAna := strings.TrimSpace(q.AnalysisLatex)
		var partsWithSol []QuestionPart
		for _, p := range parts {
			if strings.TrimSpace(p.AnswerLatex) != "" || strings.TrimSpace(p.AnalysisLatex) != "" {
				partsWithSol = append(partsWithSol, p)
			}
		}
		if len(partsWithSol) > 0 {
			for _, p := range partsWithSol {
				lines := []string{fmt.Sprintf(`\paragraph{%s}`, texText(heading+" "+formatExportPartNo(p.PartNo)))}
				if a := strings.TrimSpace(p.AnswerLatex); a != "" {
					lines = append(lines, `\par \textbf{参考答案：} `+a)
				}
				if an := strings.TrimSpace(p.AnalysisLatex); an != "" {
					lines = append(lines, `\par \textbf{解析：} `+an)
				}
				answerEntries = append(answerEntries, strings.Join(lines, "\n"))
			}
		} else if parentAns != "" || parentAna != "" {
			lines := []string{fmt.Sprintf(`\paragraph{%s}`, texText(heading))}
			if parentAns != "" {
				lines = append(lines, `\par \textbf{参考答案：} `+parentAns)
			}
			if parentAna != "" {
				lines = append(lines, `\par \textbf{解析：} `+parentAna)
			}
			answerEntries = append(answerEntries, strings.Join(lines, "\n"))
		}
	}

	sections := []string{
		"% Compile with XeLaTeX",
		`\documentclass{article}`,
		`\usepackage[UTF8]{ctex}`,
		`\xeCJKDeclareCharClass{CJK}{"2460 -> "2473}`,
		`\usepackage{amsmath,amssymb,tikz}`,
		`\begin{document}`,
		fmt.Sprintf(`\section*{%s}`, texText(title)),
	}
	sections = append(sections, body...)
	if len(answerEntries) > 0 {
		sections = append(sections, `\clearpage`, `\section*{参考答案与解析}`)
		sections = append(sections, answerEntries...)
	}
	sections = append(sections, `\end{document}`, "")
	return strings.Join(sections, "\n\n")
}
