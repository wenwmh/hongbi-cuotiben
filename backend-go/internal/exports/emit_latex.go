package exports

import (
	"fmt"
	"io"
	"strings"
)

// EmitLaTeX renders ExportDocument into a complete XeLaTeX-compilable document
// directly to w with zero external drift.
func EmitLaTeX(w io.Writer, doc *ExportDocument, opts RenderOptions) error {
	var bw errWriter
	bw.w = w

	bw.writeStr("% Compile with XeLaTeX\n")
	bw.writeStr("\\documentclass[11pt]{ctexart}\n")
	bw.writeStr("\\xeCJKDeclareCharClass{CJK}{\"2460 -> \"2473}\n")
	bw.writeStr("\\usepackage[margin=2cm]{geometry}\n")
	bw.writeStr("\\usepackage{amsmath,amssymb,graphicx,tikz}\n")
	bw.writeStr("\\usetikzlibrary{arrows.meta,calc,angles,quotes,patterns}\n\n")
	bw.writeStr("\\begin{document}\n\n")
	bw.writeStr("\\section*{" + EscapeTeXText(doc.Title) + "}\n\n")
	if sub := strings.TrimSpace(doc.Subtitle); sub != "" {
		bw.writeStr("\\noindent{\\small " + EscapeTeXText(sub) + "}\\par\\medskip\n\n")
	}

	for idx, q := range doc.Questions {
		writeLaTeXQuestion(&bw, doc, idx, q, opts)
	}

	if opts.ShowAnswers || opts.IncludeStudentWrong {
		entries := CollectAnswerEntries(doc.Questions, opts)
		if len(entries) > 0 {
			secTitle := "参考答案与解析"
			if !opts.ShowAnswers {
				secTitle = "原错解记录"
			}
			bw.writeStr("\\clearpage\n\n\\section*{" + secTitle + "}\n\n")
			for _, e := range entries {
				bw.writeStr("\\paragraph{" + EscapeTeXText(e.Heading) + "}\n")
				if e.StudentWrongLatex != "" {
					bw.writeStr("\\par \\textbf{原错解：} " + SanitizeLaTeXContent(e.StudentWrongLatex) + "\n")
				}
				if e.AnswerLatex != "" {
					bw.writeStr("\\par \\textbf{参考答案：} " + SanitizeLaTeXContent(e.AnswerLatex) + "\n")
				}
				if e.AnalysisLatex != "" {
					bw.writeStr("\\par \\textbf{解析：} " + SanitizeLaTeXContent(e.AnalysisLatex) + "\n")
				}
				if len(e.RubricSummaryLines) > 0 {
					bw.writeStr("\\par \\textbf{采分点：} " + SanitizeLaTeXContent(strings.Join(e.RubricSummaryLines, "；")) + "\n")
				}
				bw.writeStr("\n")
			}
		}
	}

	bw.writeStr("\\end{document}\n")
	return bw.err
}

func writeLaTeXQuestion(bw *errWriter, doc *ExportDocument, idx int, q ExportQuestion, opts RenderOptions) {
	qKey := q.Key
	if qKey == "" {
		qKey = fmt.Sprintf("index:%d", idx)
	}
	var resolved *ResolvedQuestionMedia
	if opts.Plan != nil {
		resolved = opts.Plan.ByQuestion[qKey]
	}

	stem := strings.TrimSpace(q.StemLatex)
	if len(q.Parts) > 0 {
		stem = StripDuplicatePartsFromStem(stem, q.Parts)
	}
	headLine := "\\paragraph{" + EscapeTeXText(q.No) + "}"
	if stem != "" {
		headLine += " " + SanitizeLaTeXContent(stem)
	}
	bw.writeStr(headLine + "\n\n")

	// Main figure
	if resolved != nil && resolved.FigurePath != "" {
		figWidth := "0.65\\textwidth"
		if q.OptionLayout == "in_stem_figure" {
			figWidth = "0.85\\textwidth"
		}
		bw.writeStr(fmt.Sprintf("\\par\\begin{center}\n\\includegraphics[width=%s,height=6.5cm,keepaspectratio]{%s}\n\\end{center}\n\n", figWidth, resolved.FigurePath))
	} else if resolved != nil && resolved.FigureTikZ != "" {
		bw.writeStr("\\par\\begin{center}\n" + resolved.FigureTikZ + "\n\\end{center}\n\n")
	} else if resolved == nil && strings.TrimSpace(q.FigureTikZ) != "" {
		if tz := SanitizeTikZBlock(q.FigureTikZ); tz != "" {
			bw.writeStr("\\par\\begin{center}\n" + tz + "\n\\end{center}\n\n")
		}
	}

	if capStr := strings.TrimSpace(q.FigureCaption); capStr != "" {
		bw.writeStr("\\par " + EscapeTeXText(capStr) + "\n\n")
	}

	hasMainFig := (resolved != nil && (resolved.FigurePath != "" || resolved.FigureTikZ != "")) ||
		strings.TrimSpace(q.FigureTikZ) != "" || SanitizeSVG(q.FigureSVG) != ""
	var resOpts []ResolvedOptionMedia
	if resolved != nil {
		resOpts = resolved.Options
	}
	optMedia, fallbackLines := resolveOptionsForRender(q.OptionLayout, q.OptionsJSON, q.StructuredOptions, resOpts, hasMainFig)
	writeLaTeXOptions(bw, q.OptionLayout, optMedia, fallbackLines)

	if len(q.Parts) > 0 {
		for pIdx, part := range q.Parts {
			pLabel := FormatPartNo(part.PartNo)
			scoreTag := ""
			if (doc.IncludePartPts || q.IncludePartPts) && part.MaxScore > 0 {
				scoreTag = fmt.Sprintf(" [%s分]", FormatNumberCompact(part.MaxScore))
			}
			bw.writeStr(fmt.Sprintf("\\par %s%s %s\n\n", EscapeTeXText(pLabel), EscapeTeXText(scoreTag), SanitizeLaTeXContent(strings.TrimSpace(part.StemLatex))))

			var rp *ResolvedPartMedia
			if resolved != nil && resolved.PartsByKey != nil {
				rp = resolved.PartsByKey[part.ID]
				if rp == nil {
					rp = resolved.PartsByKey[fmt.Sprintf("part:%d", pIdx)]
				}
			}
			partHasFig := (rp != nil && (rp.FigurePath != "" || rp.FigureTikZ != "")) ||
				SanitizeSVG(ptrStr(part.FigureSVG)) != "" || strings.TrimSpace(ptrStr(part.FigureTikZ)) != ""
			var rpOpts []ResolvedOptionMedia
			if rp != nil {
				rpOpts = rp.Options
			}
			pOptMedia, pFallback := resolveOptionsForRender(part.OptionLayout, part.OptionsJSON, part.StructuredOptions, rpOpts, partHasFig)
			writeLaTeXOptions(bw, part.OptionLayout, pOptMedia, pFallback)

			if rp != nil && rp.FigurePath != "" {
				bw.writeStr(fmt.Sprintf("\\par\\begin{center}\n\\includegraphics[width=0.6\\textwidth,height=5.5cm,keepaspectratio]{%s}\n\\end{center}\n\n", rp.FigurePath))
			} else if rp != nil && rp.FigureTikZ != "" {
				bw.writeStr("\\par\\begin{center}\n" + rp.FigureTikZ + "\n\\end{center}\n\n")
			} else if rp == nil && strings.TrimSpace(ptrStr(part.FigureTikZ)) != "" {
				if tz := SanitizeTikZBlock(ptrStr(part.FigureTikZ)); tz != "" {
					bw.writeStr("\\par\\begin{center}\n" + tz + "\n\\end{center}\n\n")
				}
			}
			if opts.IncludeAnswerSpace && part.Kind == "written" {
				bw.writeStr("\\par\\vspace{1.8cm}\n\n")
			}
		}
	} else if opts.IncludeAnswerSpace {
		if q.Kind == "written" {
			bw.writeStr("\\par\\vspace{3.2cm}\n\n")
		} else if q.Kind == "fill" {
			bw.writeStr("\\par\\vspace{0.8cm}\n\n")
		}
	}
}

func resolveOptionsForRender(
	layout string,
	optionsJSON []string,
	structured []StructuredOption,
	resolved []ResolvedOptionMedia,
	hasFigure bool,
) ([]ResolvedOptionMedia, []string) {
	if layout == "in_stem_figure" {
		return nil, nil
	}
	if len(resolved) > 0 {
		return resolved, nil
	}
	if len(structured) > 0 {
		ordered := OrderStructuredOptions(structured)
		out := make([]ResolvedOptionMedia, 0, len(ordered))
		hasSubstance := false
		for _, o := range ordered {
			c := strings.TrimSpace(o.ContentLatex)
			svg := SanitizeSVG(ptrStr(o.FigureSVG))
			tz := SanitizeTikZBlock(ptrStr(o.FigureTikZ))
			if c != "" || svg != "" || tz != "" {
				hasSubstance = true
			}
			out = append(out, ResolvedOptionMedia{
				Key:          strings.ToUpper(strings.TrimSpace(o.Key)),
				ContentLatex: c,
				FigureSVG:    svg,
				FigureTikZ:   tz,
			})
		}
		if hasSubstance {
			return out, nil
		}
		if hasFigure {
			return nil, nil
		}
	}
	var lines []string
	for _, s := range optionsJSON {
		if t := strings.TrimSpace(s); t != "" {
			lines = append(lines, t)
		}
	}
	return nil, lines
}

func pickOptionColumns(layout string, opts []ResolvedOptionMedia) int {
	switch layout {
	case "inline-4":
		return 4
	case "grid-2":
		return 2
	case "list", "stack":
		return 1
	}
	if len(opts) <= 4 {
		allShort := true
		for _, o := range opts {
			if len([]rune(strings.TrimSpace(o.ContentLatex))) > 12 {
				allShort = false
				break
			}
		}
		if allShort {
			return 4
		}
	}
	return 2
}

func writeLaTeXOptions(bw *errWriter, layout string, opts []ResolvedOptionMedia, fallbackLines []string) {
	if layout == "in_stem_figure" {
		return
	}
	hasMedia := false
	for _, o := range opts {
		if o.FigurePath != "" || o.FigureTikZ != "" {
			hasMedia = true
			break
		}
	}
	if hasMedia {
		cols := pickOptionColumns(layout, opts)
		if cols == 1 {
			for _, o := range opts {
				bw.writeStr("\\par \\textbf{" + EscapeTeXText(o.Key) + ".}")
				if o.ContentLatex != "" {
					bw.writeStr(" " + SanitizeLaTeXContent(o.ContentLatex))
				}
				if o.FigurePath != "" {
					bw.writeStr("\n\\par\\noindent\\includegraphics[width=0.55\\textwidth,height=4.5cm,keepaspectratio]{" + o.FigurePath + "}")
				} else if o.FigureTikZ != "" {
					bw.writeStr("\n\\par\\noindent\n" + o.FigureTikZ)
				} else if o.ContentLatex == "" {
					bw.writeStr(" （配图缺失）")
				}
				bw.writeStr("\n\n")
			}
			return
		}
		boxWidth := "0.45\\textwidth"
		imgHeight := "3.8cm"
		if cols == 4 {
			boxWidth = "0.22\\textwidth"
			imgHeight = "2.8cm"
		}
		for i := 0; i < len(opts); i += cols {
			end := i + cols
			if end > len(opts) {
				end = len(opts)
			}
			bw.writeStr("\\par\\noindent\n")
			for j, o := range opts[i:end] {
				if j > 0 {
					bw.writeStr("\\hfill\n")
				}
				bw.writeStr("\\begin{minipage}[t]{" + boxWidth + "}\n\\centering\n\\textbf{" + EscapeTeXText(o.Key) + ".}")
				if o.FigurePath != "" {
					bw.writeStr(fmt.Sprintf("\\\\[2pt]\n\\includegraphics[width=0.95\\linewidth,height=%s,keepaspectratio]{%s}", imgHeight, o.FigurePath))
				} else if o.FigureTikZ != "" {
					if cols == 4 {
						bw.writeStr("\\\\[2pt]\n\\resizebox{\\linewidth}{!}{%\n" + o.FigureTikZ + "\n}")
					} else {
						bw.writeStr("\\\\[2pt]\n" + o.FigureTikZ)
					}
				} else if o.ContentLatex == "" {
					bw.writeStr("\\\\[2pt]\n（配图缺失）")
				}
				if o.ContentLatex != "" {
					bw.writeStr("\\\\[2pt]\n" + SanitizeLaTeXContent(o.ContentLatex))
				}
				bw.writeStr("\n\\end{minipage}")
			}
			bw.writeStr("\n\n")
		}
		return
	}
	if len(opts) > 0 {
		for _, o := range opts {
			if o.ContentLatex != "" {
				bw.writeStr("\\par " + EscapeTeXText(o.Key) + ". " + SanitizeLaTeXContent(o.ContentLatex) + "\n\n")
			}
		}
		return
	}
	for _, line := range fallbackLines {
		bw.writeStr("\\par " + SanitizeLaTeXContent(line) + "\n\n")
	}
}

type errWriter struct {
	w   io.Writer
	err error
}

func (e *errWriter) writeStr(s string) {
	if e.err != nil {
		return
	}
	_, e.err = io.WriteString(e.w, s)
}
