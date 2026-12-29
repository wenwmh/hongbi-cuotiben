package papers

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

func collectFigureKeys(figKey *string, opts []StructuredOption, parts []QuestionPart) []string {
	seen := make(map[string]struct{})
	add := func(k *string) {
		if k == nil {
			return
		}
		if t := strings.TrimSpace(*k); t != "" {
			seen[t] = struct{}{}
		}
	}
	add(figKey)
	for _, o := range opts {
		add(o.FigureImageKey)
	}
	for _, p := range parts {
		add(p.FigureImageKey)
		for _, o := range p.StructuredOptions {
			add(o.FigureImageKey)
		}
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (s *Service) cleanupRetiredFigureKeys(ctx context.Context, keys []string) {
	if s.store == nil || len(keys) == 0 {
		return
	}
	_ = db.DeleteOrphans(ctx, s.pool, s.store, keys)
}

func deleteSpatialRegionsForTargetsTx(ctx context.Context, qtx *sqlcgen.Queries, targetIDs []string, paperID string) error {
	uniq := uniqueNonEmptySorted(targetIDs)
	if len(uniq) == 0 {
		return nil
	}
	regs, err := qtx.ListSpatialRegionsByTargets(ctx, sqlcgen.ListSpatialRegionsByTargetsParams{
		Column1: uniq,
		Column2: paperID,
	})
	if err != nil || len(regs) == 0 {
		return err
	}
	ids := make([]string, len(regs))
	for i, r := range regs {
		ids[i] = r.ID
	}
	sort.Strings(ids)
	return qtx.DeleteSpatialRegionsByIDs(ctx, ids)
}

func renderPaperFullLatex(title string, qs []sqlcgen.ListPaperQuestionsByPaperIDRow) string {
	esc := func(s string) string {
		return strings.NewReplacer(
			`\`, `\textbackslash{}`, `{`, `\{`, `}`, `\}`, `#`, `\#`,
			`$`, `\$`, `%`, `\%`, `&`, `\&`, `_`, `\_`, `^`, `\^{}`, `~`, `\~{}`,
		).Replace(s)
	}
	fmtPartNo := func(p string) string {
		t := strings.TrimSpace(p)
		if t == "" || strings.HasPrefix(t, "(") || strings.HasPrefix(t, "（") {
			return t
		}
		return "(" + t + ")"
	}
	body := make([]string, 0, len(qs)*3)
	answers := make([]string, 0, len(qs))
	for _, q := range qs {
		parts := applyPartScoresOverride(parseQuestionParts(q.Parts), parsePartScoreOverrideMap(q.PartScoresOverride))
		sOpts := parseStructuredOptions(q.StructuredOptions)
		oLines := parseStringSlice(q.OptionsJson)
		body = append(body, strings.TrimRight(fmt.Sprintf(`\paragraph{%s} %s`, esc(q.No), strings.TrimSpace(q.StemLatex)), " \t"))
		if q.FigureTikz != nil && strings.TrimSpace(*q.FigureTikz) != "" {
			body = append(body, strings.TrimSpace(*q.FigureTikz))
		}
		if q.FigureCaption != nil && strings.TrimSpace(*q.FigureCaption) != "" {
			body = append(body, `\par `+esc(*q.FigureCaption))
		}
		if q.OptionLayout != "in_stem_figure" {
			if len(sOpts) > 0 {
				for _, o := range sOpts {
					if c := strings.TrimSpace(o.ContentLatex); c != "" {
						body = append(body, fmt.Sprintf(`\par %s. %s`, esc(o.Key), c))
					}
				}
			} else {
				for _, l := range oLines {
					if t := strings.TrimSpace(l); t != "" {
						body = append(body, `\par `+t)
					}
				}
			}
		}
		for _, p := range parts {
			tag := ""
			if p.MaxScore > 0 {
				tag = fmt.Sprintf(" [%g分]", p.MaxScore)
			}
			body = append(body, fmt.Sprintf(`\par %s%s %s`, esc(fmtPartNo(p.PartNo)), tag, p.StemLatex))
		}
		heading := strings.TrimSpace(q.No)
		if heading == "" {
			heading = "题目"
		} else if !strings.HasPrefix(heading, "第") {
			heading = "第 " + heading + " 题"
		}
		var withSol []QuestionPart
		for _, p := range parts {
			if strings.TrimSpace(p.AnswerLatex) != "" || strings.TrimSpace(p.AnalysisLatex) != "" {
				withSol = append(withSol, p)
			}
		}
		if len(withSol) > 0 {
			for _, p := range withSol {
				lines := []string{fmt.Sprintf(`\paragraph{%s}`, esc(heading+" "+fmtPartNo(p.PartNo)))}
				if a := strings.TrimSpace(p.AnswerLatex); a != "" {
					lines = append(lines, `\par \textbf{参考答案：} `+a)
				}
				if an := strings.TrimSpace(p.AnalysisLatex); an != "" {
					lines = append(lines, `\par \textbf{解析：} `+an)
				}
				answers = append(answers, strings.Join(lines, "\n"))
			}
		} else if strings.TrimSpace(q.AnswerLatex) != "" || strings.TrimSpace(q.AnalysisLatex) != "" {
			lines := []string{fmt.Sprintf(`\paragraph{%s}`, esc(heading))}
			if a := strings.TrimSpace(q.AnswerLatex); a != "" {
				lines = append(lines, `\par \textbf{参考答案：} `+a)
			}
			if an := strings.TrimSpace(q.AnalysisLatex); an != "" {
				lines = append(lines, `\par \textbf{解析：} `+an)
			}
			answers = append(answers, strings.Join(lines, "\n"))
		}
	}
	secs := []string{
		"% Compile with XeLaTeX", `\documentclass{article}`, `\usepackage[UTF8]{ctex}`,
		`\xeCJKDeclareCharClass{CJK}{"2460 -> "2473}`, `\usepackage{amsmath,amssymb,tikz}`,
		`\begin{document}`, fmt.Sprintf(`\section*{%s}`, esc(title)),
	}
	secs = append(secs, body...)
	if len(answers) > 0 {
		secs = append(secs, `\clearpage`, `\section*{参考答案与解析}`)
		secs = append(secs, answers...)
	}
	secs = append(secs, `\end{document}`, "")
	return strings.Join(secs, "\n\n")
}
