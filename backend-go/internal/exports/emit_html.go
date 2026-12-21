package exports

import (
	"context"
	"encoding/base64"
	"fmt"
	"html"
	"io"
	"strings"
)

var verdictSymbol = map[string]string{
	"correct": "✓",
	"partial": "△",
	"wrong":   "×",
	"blank":   "×",
	"review":  "?",
}

// HTMLRenderOptions extends RenderOptions with streaming asset access for offline self-contained HTML.
type HTMLRenderOptions struct {
	RenderOptions
	Store AssetStore
}

// EmitHTML streams Printable A4 HTML directly to w with strict HTML escaping,
// allowlist SVG sanitization, and O(1) streaming base64 inline raster images.
func EmitHTML(ctx context.Context, w io.Writer, doc *ExportDocument, opts HTMLRenderOptions) error {
	bw := errWriter{w: w}
	copyBuf := make([]byte, streamCopyBufSize)

	safeTitle := html.EscapeString(strings.TrimSpace(doc.Title))
	bw.writeStr("<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"UTF-8\" />\n")
	bw.writeStr("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />\n")
	bw.writeStr("<title>" + safeTitle + "</title>\n")
	bw.writeStr(printableHTMLCSS + "\n</head>\n<body>\n")
	bw.writeStr("  <div class=\"toolbar\"><button type=\"button\" class=\"print-btn\" onclick=\"window.print()\">打印 / 另存为 A4 PDF</button></div>\n")
	bw.writeStr("  <main class=\"sheet\">\n    <header class=\"doc-header\">\n      <div>\n")
	bw.writeStr("        <h1 class=\"doc-title\">" + safeTitle + "</h1>\n")
	if sub := strings.TrimSpace(doc.Subtitle); sub != "" {
		bw.writeStr("        <p class=\"doc-sub\">" + html.EscapeString(sub) + "</p>\n")
	}
	bw.writeStr("      </div>\n")
	if len(doc.HeaderMeta) > 0 {
		bw.writeStr("      <div class=\"doc-meta\">")
		for _, m := range doc.HeaderMeta {
			bw.writeStr("<span>" + html.EscapeString(m.Label) + "：<strong>" + html.EscapeString(m.Value) + "</strong></span>")
		}
		bw.writeStr("</div>\n")
	}
	bw.writeStr("    </header>\n    <section>\n")

	for idx, q := range doc.Questions {
		if err := ctx.Err(); err != nil {
			return err
		}
		writeHTMLQuestion(ctx, &bw, doc, idx, q, opts, copyBuf)
		if bw.err != nil {
			return bw.err
		}
	}

	bw.writeStr("    </section>\n")

	if opts.ShowAnswers {
		entries := CollectAnswerEntries(doc.Questions, opts.RenderOptions)
		if len(entries) > 0 {
			bw.writeStr("    <details class=\"answer-appendix\" open>\n")
			bw.writeStr("      <summary>参考答案与采分点解析（可打印附后或折叠自测）</summary>\n")
			for i, e := range entries {
				bw.writeStr("      <div class=\"ans-item\">\n")
				scoreNote := ""
				if e.MaxScore > 0 {
					scoreNote = fmt.Sprintf("（满分 %s 分）", FormatNumberCompact(e.MaxScore))
				}
				bw.writeStr(fmt.Sprintf("        <div class=\"ans-title\">%d. %s%s</div>\n", i+1, html.EscapeString(e.Heading), html.EscapeString(scoreNote)))
				if e.StudentWrongLatex != "" {
					bw.writeStr("        <div class=\"ans-sub\"><strong>原错解：</strong>" + html.EscapeString(e.StudentWrongLatex) + "</div>\n")
				}
				if e.AnswerLatex != "" {
					bw.writeStr("        <div class=\"ans-main\"><strong>参考答案：</strong>" + html.EscapeString(e.AnswerLatex) + "</div>\n")
				} else if !e.HasSubpartAnswers {
					bw.writeStr("        <div class=\"ans-main\"><strong>参考答案：</strong>（暂无标准答案，请以课堂讲解为准）</div>\n")
				}
				if e.AnalysisLatex != "" {
					bw.writeStr("        <div class=\"ans-sub\"><strong>解析：</strong>" + html.EscapeString(e.AnalysisLatex) + "</div>\n")
				}
				if len(e.RubricSummaryLines) > 0 {
					bw.writeStr("        <ul class=\"ans-rubric\">")
					for _, line := range e.RubricSummaryLines {
						bw.writeStr("<li>" + html.EscapeString(line) + "</li>")
					}
					bw.writeStr("</ul>\n")
				}
				bw.writeStr("      </div>\n")
			}
			bw.writeStr("    </details>\n")
		}
	}

	bw.writeStr("  </main>\n</body>\n</html>\n")
	return bw.err
}

func writeHTMLQuestion(
	ctx context.Context,
	bw *errWriter,
	doc *ExportDocument,
	idx int,
	q ExportQuestion,
	opts HTMLRenderOptions,
	copyBuf []byte,
) {
	qKey := q.Key
	if qKey == "" {
		qKey = fmt.Sprintf("index:%d", idx)
	}
	var resolved *ResolvedQuestionMedia
	if opts.Plan != nil {
		resolved = opts.Plan.ByQuestion[qKey]
	}

	bw.writeStr("<article class=\"q-card\">\n  <div class=\"q-head\">\n    <div class=\"q-title\">\n")
	bw.writeStr(fmt.Sprintf("      <span class=\"q-index\">%d.</span>\n", idx+1))
	bw.writeStr("      <span class=\"q-no\">" + html.EscapeString(FormatQuestionHeading(q.No)) + "</span>\n")
	if sr := q.StudentRecord; sr != nil && sr.Verdict != "" {
		if sr.Page > 0 {
			bw.writeStr(fmt.Sprintf("      <span class=\"badge badge-page\">原卷 P%d</span>\n", sr.Page))
		}
		vSym := verdictSymbol[sr.Verdict]
		vLbl := verdictLabel[sr.Verdict]
		if vLbl == "" {
			vLbl = sr.Verdict
		}
		bw.writeStr("      <span class=\"badge badge-verdict\">" + html.EscapeString(strings.TrimSpace(vSym+" "+vLbl)) + "</span>\n")
		if lbl := errorTagLabel[sr.ErrorTag]; lbl != "" {
			bw.writeStr("      <span class=\"badge badge-tag\">" + html.EscapeString(lbl) + "</span>\n")
		}
		bw.writeStr("    </div>\n")
		bw.writeStr(fmt.Sprintf("    <div class=\"q-score\">%s / %s 分</div>\n", html.EscapeString(FormatOptScore(sr.Score)), html.EscapeString(FormatNumberCompact(sr.MaxScore))))
	} else {
		bw.writeStr("    </div>\n")
		if q.MaxScore > 0 {
			bw.writeStr(fmt.Sprintf("    <div class=\"q-score\">%s 分</div>\n", html.EscapeString(FormatNumberCompact(q.MaxScore))))
		}
	}
	bw.writeStr("  </div>\n")

	// Stem section
	bw.writeStr("  <div class=\"section\"><div class=\"section-label\">原题题干</div>")
	stem := strings.TrimSpace(q.StemLatex)
	if len(q.Parts) > 0 {
		stem = StripDuplicatePartsFromStem(stem, q.Parts)
	}
	if stem != "" {
		bw.writeStr("<div class=\"math-block\">" + html.EscapeString(stem) + "</div>")
	} else if q.StudentRecord != nil && q.StudentRecord.Page > 0 {
		bw.writeStr(fmt.Sprintf("<div class=\"muted\">（未关联结构化题干，请对照原卷第 %d 页）</div>", q.StudentRecord.Page))
	}

	hasMainFig := (resolved != nil && (resolved.Asset != nil || resolved.FigureSVG != "")) || SanitizeSVG(q.FigureSVG) != ""
	var resOpts []ResolvedOptionMedia
	if resolved != nil {
		resOpts = resolved.Options
	}
	optMedia, fallbackLines := resolveOptionsForRender(q.OptionLayout, q.OptionsJSON, q.StructuredOptions, resOpts, hasMainFig)
	writeHTMLOptions(ctx, bw, q.No, q.OptionLayout, optMedia, fallbackLines, opts.Store, copyBuf)

	writeHTMLFigure(ctx, bw, resolved, SanitizeSVG(q.FigureSVG), q.FigureCaption, fmt.Sprintf("第 %s 题配图", q.No), opts.Store, copyBuf)

	if len(q.Parts) > 0 {
		bw.writeStr("<div class=\"part-list\">")
		for pIdx, part := range q.Parts {
			pLabel := FormatPartNo(part.PartNo)
			scoreMeta := ""
			if part.MaxScore > 0 {
				scoreMeta = fmt.Sprintf("（%s 分）", FormatNumberCompact(part.MaxScore))
			}
			bw.writeStr("<div class=\"part-item\"><div class=\"part-stem\"><strong>" + html.EscapeString(pLabel) + "</strong>" +
				html.EscapeString(scoreMeta) + html.EscapeString(strings.TrimSpace(part.StemLatex)) + "</div>")
			var rp *ResolvedPartMedia
			if resolved != nil && resolved.PartsByKey != nil {
				rp = resolved.PartsByKey[part.ID]
				if rp == nil {
					rp = resolved.PartsByKey[fmt.Sprintf("part:%d", pIdx)]
				}
			}
			var rpOpts []ResolvedOptionMedia
			if rp != nil {
				rpOpts = rp.Options
			}
			pHasFig := (rp != nil && (rp.Asset != nil || rp.FigureSVG != "")) || SanitizeSVG(ptrStr(part.FigureSVG)) != ""
			pOptMedia, pFallback := resolveOptionsForRender(part.OptionLayout, nil, part.StructuredOptions, rpOpts, pHasFig)
			writeHTMLOptions(ctx, bw, q.No+"-"+part.PartNo, part.OptionLayout, pOptMedia, pFallback, opts.Store, copyBuf)
			writeHTMLPartFigure(ctx, bw, rp, SanitizeSVG(ptrStr(part.FigureSVG)), fmt.Sprintf("第 %s 题 %s 配图", q.No, pLabel), opts.Store, copyBuf)
			bw.writeStr("</div>")
		}
		bw.writeStr("</div>")
	}
	bw.writeStr("</div>\n")

	if sr := q.StudentRecord; sr != nil {
		writeHTMLStudentRecord(bw, sr)
	}
	if opts.IncludeAnswerSpace {
		bw.writeStr("  <div class=\"redo-box\"><div class=\"redo-label\">订正与作答区</div></div>\n")
	}
	bw.writeStr("</article>\n")
}

func writeHTMLFigure(
	ctx context.Context,
	bw *errWriter,
	resolved *ResolvedQuestionMedia,
	fallbackSVG, caption, alt string,
	store AssetStore,
	copyBuf []byte,
) {
	capHTML := ""
	if c := strings.TrimSpace(caption); c != "" {
		capHTML = "<figcaption class=\"q-figure-caption\">" + html.EscapeString(c) + "</figcaption>"
	}
	if resolved != nil && resolved.Asset != nil && resolved.Asset.StorageKey != "" {
		bw.writeStr("<figure class=\"q-figure\">")
		streamInlineImg(ctx, bw, store, resolved.Asset.StorageKey, resolved.Asset.MIME, alt, copyBuf)
		bw.writeStr(capHTML + "</figure>")
		return
	}
	svg := fallbackSVG
	if resolved != nil && resolved.FigureSVG != "" {
		svg = resolved.FigureSVG
	}
	if svg != "" {
		bw.writeStr("<figure class=\"q-figure q-figure-svg\">" + svg + capHTML + "</figure>")
	}
}

func writeHTMLPartFigure(
	ctx context.Context,
	bw *errWriter,
	rp *ResolvedPartMedia,
	fallbackSVG, alt string,
	store AssetStore,
	copyBuf []byte,
) {
	if rp != nil && rp.Asset != nil && rp.Asset.StorageKey != "" {
		bw.writeStr("<figure class=\"q-figure\">")
		streamInlineImg(ctx, bw, store, rp.Asset.StorageKey, rp.Asset.MIME, alt, copyBuf)
		bw.writeStr("</figure>")
		return
	}
	svg := fallbackSVG
	if rp != nil && rp.FigureSVG != "" {
		svg = rp.FigureSVG
	}
	if svg != "" {
		bw.writeStr("<figure class=\"q-figure q-figure-svg\">" + svg + "</figure>")
	}
}

func writeHTMLOptions(
	ctx context.Context,
	bw *errWriter,
	qNo, layout string,
	opts []ResolvedOptionMedia,
	fallbackLines []string,
	store AssetStore,
	copyBuf []byte,
) {
	if layout == "in_stem_figure" {
		return
	}
	hasMedia := false
	for _, o := range opts {
		if (o.Asset != nil && o.Asset.StorageKey != "") || o.FigureSVG != "" {
			hasMedia = true
			break
		}
	}
	if hasMedia {
		cols := pickOptionColumns(layout, opts)
		gridCls := fmt.Sprintf("option-grid option-grid-%d", cols)
		bw.writeStr("<ul class=\"" + gridCls + "\">")
		for _, o := range opts {
			bw.writeStr("<li class=\"option-card\"><span class=\"option-key\">" + html.EscapeString(o.Key) + ".</span><div class=\"option-body\">")
			if o.Asset != nil && o.Asset.StorageKey != "" {
				bw.writeStr("<div class=\"option-fig\">")
				streamInlineImg(ctx, bw, store, o.Asset.StorageKey, o.Asset.MIME, fmt.Sprintf("第 %s 题选项 %s 配图", qNo, o.Key), copyBuf)
				bw.writeStr("</div>")
			} else if o.FigureSVG != "" {
				bw.writeStr("<div class=\"option-fig option-fig-svg\">" + o.FigureSVG + "</div>")
			}
			if o.ContentLatex != "" {
				bw.writeStr("<div class=\"option-text\">" + html.EscapeString(o.ContentLatex) + "</div>")
			}
			bw.writeStr("</div></li>")
		}
		bw.writeStr("</ul>")
		return
	}
	if len(opts) > 0 {
		bw.writeStr("<ul class=\"option-list\">")
		for _, o := range opts {
			if o.ContentLatex != "" {
				bw.writeStr("<li>" + html.EscapeString(o.Key+". "+o.ContentLatex) + "</li>")
			}
		}
		bw.writeStr("</ul>")
		return
	}
	if len(fallbackLines) > 0 {
		bw.writeStr("<ul class=\"option-list\">")
		for _, line := range fallbackLines {
			bw.writeStr("<li>" + html.EscapeString(line) + "</li>")
		}
		bw.writeStr("</ul>")
	}
}

func writeHTMLStudentRecord(bw *errWriter, sr *StudentWrongRecord) {
	if strings.TrimSpace(sr.StudentAnswerLatex) != "" || len(sr.StudentSteps) > 0 {
		bw.writeStr("  <div class=\"section\"><div class=\"section-label\">原错解记录</div>")
		if s := strings.TrimSpace(sr.StudentAnswerLatex); s != "" {
			bw.writeStr("<div class=\"wrong-box\">" + html.EscapeString(s) + "</div>")
		}
		if len(sr.StudentSteps) > 0 {
			bw.writeStr("<ol class=\"step-list\">")
			for _, step := range sr.StudentSteps {
				bw.writeStr("<li>" + html.EscapeString(step) + "</li>")
			}
			bw.writeStr("</ol>")
		}
		bw.writeStr("</div>\n")
	}
	var lost []StepScore
	for _, s := range sr.StepScores {
		if s.Score < s.MaxScore {
			lost = append(lost, s)
		}
	}
	if strings.TrimSpace(sr.Comment) != "" || len(lost) > 0 {
		bw.writeStr("  <div class=\"section\"><div class=\"section-label\">批改评语与扣分点</div>")
		if c := strings.TrimSpace(sr.Comment); c != "" {
			bw.writeStr("<p class=\"comment-text\">" + html.EscapeString(c) + "</p>")
		}
		if len(lost) > 0 {
			bw.writeStr("<ul class=\"rubric-loss\">")
			for _, s := range lost {
				note := ""
				if strings.TrimSpace(s.Note) != "" {
					note = "：" + html.EscapeString(strings.TrimSpace(s.Note))
				}
				bw.writeStr(fmt.Sprintf("<li><strong>%s</strong>（%s/%s 分）%s</li>",
					html.EscapeString(s.Step), html.EscapeString(FormatNumberCompact(s.Score)),
					html.EscapeString(FormatNumberCompact(s.MaxScore)), note))
			}
			bw.writeStr("</ul>")
		}
		bw.writeStr("</div>\n")
	}
}

func streamInlineImg(
	ctx context.Context,
	bw *errWriter,
	store AssetStore,
	key, mime, alt string,
	copyBuf []byte,
) {
	if bw.err != nil || store == nil || key == "" {
		return
	}
	rc, _, err := store.OpenStream(ctx, key, MaxFigureBytes)
	if err != nil {
		return
	}
	defer rc.Close()

	bw.writeStr("<img src=\"data:" + html.EscapeString(mime) + ";base64,")
	if bw.err != nil {
		return
	}
	enc := base64.NewEncoder(base64.StdEncoding, bw.w)
	_, copyErr := io.CopyBuffer(enc, io.LimitReader(rc, MaxFigureBytes), copyBuf)
	closeErr := enc.Close()
	if copyErr != nil {
		bw.err = copyErr
		return
	}
	if closeErr != nil {
		bw.err = closeErr
		return
	}
	bw.writeStr("\" alt=\"" + html.EscapeString(alt) + "\" />")
}
