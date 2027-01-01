package exports

import (
	"fmt"
	"io"
	"strings"
)

var (
	verdictLabel = map[string]string{
		"correct": "正确",
		"partial": "部分分",
		"wrong":   "错误",
		"blank":   "未作答",
		"review":  "待人工核对",
	}
	errorTagLabel = map[string]string{
		"calculation": "计算错误",
		"concept":     "概念/公式错误",
		"reading":     "审题偏差",
		"case_miss":   "漏讨论/漏解",
		"strategy":    "思路受阻",
		"blank":       "未作答",
		"other":       "其他问题",
	}
)

// EmitMarkdown renders ExportDocument into clean Markdown directly to w.
func EmitMarkdown(w io.Writer, doc *ExportDocument, opts RenderOptions) error {
	bw := errWriter{w: w}

	bw.writeStr("# " + SanitizeMarkdownText(strings.TrimSpace(doc.Title)) + "\n\n")
	if sub := strings.TrimSpace(doc.Subtitle); sub != "" {
		bw.writeStr(SanitizeMarkdownText(sub) + "\n\n")
	}
	if len(doc.HeaderMeta) > 0 {
		for _, m := range doc.HeaderMeta {
			bw.writeStr(fmt.Sprintf("- %s：%s\n", SanitizeMarkdownText(m.Label), SanitizeMarkdownText(m.Value)))
		}
		bw.writeStr("\n---\n\n")
	}

	for idx, q := range doc.Questions {
		writeMarkdownQuestion(&bw, doc, idx, q, opts)
	}

	if opts.ShowAnswers || opts.IncludeStudentWrong {
		entries := CollectAnswerEntries(doc.Questions, opts)
		if len(entries) > 0 {
			secTitle := "参考答案与解析"
			if !opts.ShowAnswers {
				secTitle = "原错解记录"
			}
			bw.writeStr("---\n\n<div style=\"page-break-before: always;\"></div>\n\n## " + secTitle + "\n\n")
			for _, e := range entries {
				bw.writeStr("### " + SanitizeMarkdownText(e.Heading) + "\n\n")
				if e.StudentWrongLatex != "" {
					bw.writeStr("- **原错解：** " + SanitizeMarkdownText(e.StudentWrongLatex) + "\n\n")
				}
				if e.AnswerLatex != "" {
					bw.writeStr("- **参考答案：** " + SanitizeMarkdownText(e.AnswerLatex) + "\n\n")
				}
				if e.AnalysisLatex != "" {
					bw.writeStr("- **解析：** " + SanitizeMarkdownText(e.AnalysisLatex) + "\n\n")
				}
				if len(e.RubricSummaryLines) > 0 {
					bw.writeStr("- **采分点：**\n")
					for _, line := range e.RubricSummaryLines {
						bw.writeStr("  - " + SanitizeMarkdownText(line) + "\n")
					}
					bw.writeStr("\n")
				}
			}
		}
	}

	return bw.err
}

func writeMarkdownQuestion(bw *errWriter, doc *ExportDocument, idx int, q ExportQuestion, opts RenderOptions) {
	qKey := q.Key
	if qKey == "" {
		qKey = fmt.Sprintf("index:%d", idx)
	}
	qLabel := FormatQuestionHeading(q.No)
	var resolved *ResolvedQuestionMedia
	if opts.Plan != nil {
		resolved = opts.Plan.ByQuestion[qKey]
	}

	hasStudentReview := q.StudentRecord != nil && q.StudentRecord.Verdict != ""
	if sr := q.StudentRecord; hasStudentReview {
		vLbl := verdictLabel[sr.Verdict]
		if vLbl == "" {
			vLbl = sr.Verdict
		}
		tagStr := ""
		if lbl := errorTagLabel[sr.ErrorTag]; lbl != "" {
			tagStr = " · 错因：" + lbl
		}
		bw.writeStr(fmt.Sprintf("## %d. %s（%s/%s 分 · %s%s · 原卷 P%d）\n\n",
			idx+1, SanitizeMarkdownText(qLabel), FormatOptScore(sr.Score), FormatNumberCompact(sr.MaxScore),
			SanitizeMarkdownText(vLbl), SanitizeMarkdownText(tagStr), sr.Page))
	} else {
		bw.writeStr("## " + SanitizeMarkdownText(q.No) + "\n\n")
	}

	stem := strings.TrimSpace(q.StemLatex)
	if len(q.Parts) > 0 {
		stem = StripDuplicatePartsFromStem(stem, q.Parts)
	}
	if stem != "" {
		bw.writeStr(SanitizeMarkdownText(stem) + "\n\n")
	} else if q.StudentRecord != nil && q.StudentRecord.Page > 0 {
		bw.writeStr(fmt.Sprintf("（请对照原卷第 %d 页）\n\n", q.StudentRecord.Page))
	}

	if resolved != nil && resolved.FigurePath != "" {
		bw.writeStr(fmt.Sprintf("![%s](%s)\n\n", EscapeMarkdownAlt(qLabel+"配图"), resolved.FigurePath))
	} else if resolved != nil && resolved.FigureSVG != "" {
		bw.writeStr(resolved.FigureSVG + "\n\n")
	} else if resolved == nil {
		if svg := SanitizeSVG(q.FigureSVG); svg != "" {
			bw.writeStr(svg + "\n\n")
		}
	}

	if capStr := strings.TrimSpace(q.FigureCaption); capStr != "" {
		cleanCap := strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\n", " ").Replace(capStr))
		bw.writeStr("*" + SanitizeMarkdownText(cleanCap) + "*\n\n")
	}

	hasMainFig := (resolved != nil && (resolved.FigurePath != "" || resolved.FigureSVG != "")) || SanitizeSVG(q.FigureSVG) != ""
	var resOpts []ResolvedOptionMedia
	if resolved != nil {
		resOpts = resolved.Options
	}
	optMedia, fallbackLines := resolveOptionsForRender(q.OptionLayout, q.OptionsJSON, q.StructuredOptions, resOpts, hasMainFig)
	writeMarkdownOptions(bw, qLabel, q.OptionLayout, optMedia, fallbackLines)

	if len(q.Parts) > 0 {
		for pIdx, part := range q.Parts {
			pLabel := FormatPartNo(part.PartNo)
			if (doc.IncludePartPts || q.IncludePartPts) && part.MaxScore > 0 {
				bw.writeStr(fmt.Sprintf("### %s [%s分]\n\n", SanitizeMarkdownText(pLabel), FormatNumberCompact(part.MaxScore)))
				if s := strings.TrimSpace(part.StemLatex); s != "" {
					bw.writeStr(SanitizeMarkdownText(s) + "\n\n")
				}
			} else {
				bw.writeStr(SanitizeMarkdownText(strings.TrimSpace(pLabel+" "+strings.TrimSpace(part.StemLatex))) + "\n\n")
			}
			var rp *ResolvedPartMedia
			if resolved != nil && resolved.PartsByKey != nil {
				rp = resolved.PartsByKey[part.ID]
				if rp == nil {
					rp = resolved.PartsByKey[fmt.Sprintf("part:%d", pIdx)]
				}
			}
			pHasFig := (rp != nil && (rp.FigurePath != "" || rp.FigureSVG != "")) || SanitizeSVG(ptrStr(part.FigureSVG)) != ""
			var rpOpts []ResolvedOptionMedia
			if rp != nil {
				rpOpts = rp.Options
			}
			pOptMedia, pFallback := resolveOptionsForRender(part.OptionLayout, part.OptionsJSON, part.StructuredOptions, rpOpts, pHasFig)
			writeMarkdownOptions(bw, qLabel+" "+pLabel, part.OptionLayout, pOptMedia, pFallback)
			if rp != nil && rp.FigurePath != "" {
				bw.writeStr(fmt.Sprintf("![%s](%s)\n\n", EscapeMarkdownAlt(qLabel+" "+pLabel+" 配图"), rp.FigurePath))
			} else if rp != nil && rp.FigureSVG != "" {
				bw.writeStr(rp.FigureSVG + "\n\n")
			} else if rp == nil {
				if svg := SanitizeSVG(ptrStr(part.FigureSVG)); svg != "" {
					bw.writeStr(svg + "\n\n")
				}
			}
			if opts.IncludeAnswerSpace && !hasStudentReview && part.Kind == "written" {
				bw.writeStr("> （作答区）\n\n")
			}
		}
	} else if opts.IncludeAnswerSpace && !hasStudentReview && (q.Kind == "written" || q.Kind == "fill") {
		bw.writeStr("> （作答区）\n\n")
	}

	if hasStudentReview {
		writeMarkdownStudentReview(bw, q.StudentRecord)
	}
}

func writeMarkdownStudentReview(bw *errWriter, sr *StudentWrongRecord) {
	if s := strings.TrimSpace(sr.StudentAnswerLatex); s != "" {
		bw.writeStr("**原错解：**\n\n" + SanitizeMarkdownText(s) + "\n\n")
	}
	if len(sr.StudentSteps) > 0 {
		bw.writeStr("**手写过程记录：**\n")
		for i, step := range sr.StudentSteps {
			bw.writeStr(fmt.Sprintf("%d. %s\n", i+1, SanitizeMarkdownText(step)))
		}
		bw.writeStr("\n")
	}
	if c := strings.TrimSpace(sr.Comment); c != "" {
		bw.writeStr("**批改评语：** " + SanitizeMarkdownText(c) + "\n\n")
	}
	var lost []StepScore
	for _, s := range sr.StepScores {
		if s.Score < s.MaxScore {
			lost = append(lost, s)
		}
	}
	if len(lost) > 0 {
		bw.writeStr("**失分采分点：**\n")
		for _, s := range lost {
			note := ""
			if strings.TrimSpace(s.Note) != "" {
				note = "：" + SanitizeMarkdownText(strings.TrimSpace(s.Note))
			}
			bw.writeStr(fmt.Sprintf("- %s（%s/%s 分）%s\n", SanitizeMarkdownText(s.Step), FormatNumberCompact(s.Score), FormatNumberCompact(s.MaxScore), note))
		}
		bw.writeStr("\n")
	}
	bw.writeStr("**订正作答：**\n\n> （请在此处重新书写完整解答过程）\n\n---\n\n")
}

func writeMarkdownOptions(bw *errWriter, qLabel, layout string, opts []ResolvedOptionMedia, fallbackLines []string) {
	if layout == "in_stem_figure" {
		return
	}
	hasMedia := false
	for _, o := range opts {
		if o.FigurePath != "" || o.FigureSVG != "" {
			hasMedia = true
			break
		}
	}
	if hasMedia {
		for _, o := range opts {
			suffix := ""
			if o.ContentLatex != "" {
				suffix = " " + SanitizeMarkdownText(o.ContentLatex)
			}
			bw.writeStr("- **" + SanitizeMarkdownText(o.Key) + ".**" + suffix + "\n")
			if o.FigurePath != "" {
				bw.writeStr(fmt.Sprintf("  ![%s](%s)\n", EscapeMarkdownAlt(qLabel+" 选项 "+o.Key+" 配图"), o.FigurePath))
			} else if o.FigureSVG != "" {
				bw.writeStr("  " + o.FigureSVG + "\n")
			} else if o.ContentLatex == "" {
				bw.writeStr("  （配图缺失）\n")
			}
		}
		bw.writeStr("\n")
		return
	}
	if len(opts) > 0 {
		wrote := false
		for _, o := range opts {
			if o.ContentLatex != "" {
				bw.writeStr(SanitizeMarkdownText(o.Key) + ". " + SanitizeMarkdownText(o.ContentLatex) + "\n\n")
				wrote = true
			}
		}
		if wrote {
			return
		}
	}
	for _, line := range fallbackLines {
		bw.writeStr(SanitizeMarkdownText(line) + "\n\n")
	}
}
