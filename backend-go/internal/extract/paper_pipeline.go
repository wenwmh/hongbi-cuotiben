package extract

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"golang.org/x/text/unicode/norm"
)

const (
	stage2Concurrency   = 3
	stage2DefaultBudget = 270 * time.Second
)

// ExtractPaperInput configures multi-page spatial-provenance paper extraction.
type ExtractPaperInput struct {
	Engine             *agent.ReActEngine
	Config             agent.ModelConfig
	PyTools            *pytools.Client
	Pages              []agent.PageImage
	References         []agent.PageImage
	PromptBody         string
	AutoSortPages      bool
	CropReferenceImage func(ctx context.Context, page int, bbox [4]float64) (*agent.PageImage, error)
	Stage2Budget       time.Duration
	OnMeta             func(agent.AIMeta)
	OnProgress         func(text string)
}

// ExtractPaperPages executes optional silent page-order calibration, 4-page interleaved
// sliding-window extraction (with truncation bisection), spatial consistency auditing,
// and Stage-2 SceneGraph IR synthesis for stem, part, and option diagrams.
func ExtractPaperPages(ctx context.Context, in ExtractPaperInput) ([]ExtractedQuestionRow, error) {
	if len(in.Pages) == 0 {
		return nil, errors.New("未提供可提取的试卷页面")
	}
	pages := append([]agent.PageImage(nil), in.Pages...)
	if in.AutoSortPages && len(pages) > 1 {
		if in.OnProgress != nil {
			in.OnProgress("正在自动校准多页原卷页序…")
		}
		if reordered, ok := sortExamPagesSilently(ctx, in.Engine, in.Config, pages, in.OnMeta); ok {
			pages = reordered
		}
	}

	sourcePages := numberLogicalPages(pages)
	systemPrompt := prompts.ComposeExtractPrompt(in.PromptBody, topicInstruction)
	schema := extractPaperOutputSchema()
	hasOfficialRefs := len(in.References) > 0

	windows := BuildExtractionWindows(pages)
	byPage := make([][]ExtractedQuestionRow, len(pages)+1)

	for len(windows) > 0 {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		win := windows[0]
		windows = windows[1:]

		rangeLabel := fmt.Sprintf("第 %d–%d 页", win[0].Page, win[len(win)-1].Page)
		if in.OnProgress != nil {
			in.OnProgress("正在提取" + rangeLabel)
		}

		res, err := in.Engine.Run(ctx, agent.RunRequest{
			Config: in.Config, SystemPrompt: systemPrompt, OnMeta: in.OnMeta,
			Pages: win, References: in.References, PageLabelPrefix: "试卷原卷",
			OutputSchema: schema, ImageDetail: agent.ImageDetailHigh,
			OnProgress: func(msg string) {
				if in.OnProgress != nil {
					in.OnProgress(rangeLabel + " · " + msg)
				}
			},
			Validate: func(raw any) (any, error) {
				return decodeExtractedWindowQuestions(raw, win, hasOfficialRefs)
			},
		})
		if err != nil {
			if len(win) > 1 && agent.IsOutputTruncatedError(err) {
				mid := (len(win) + 1) / 2
				if in.OnProgress != nil {
					in.OnProgress(rangeLabel + " 输出达到长度上限，自动拆分为两段重试")
				}
				windows = append([][]agent.PageImage{win[:mid], win[mid:]}, windows...)
				continue
			}
			return nil, err
		}

		addPaperWindow(byPage, win[0].Page, res.Data.([]ExtractedQuestionRow))
	}

	assembled := assemblePaperRows(byPage)
	if len(assembled) == 0 {
		return nil, errors.New("未在原卷中识别到可提取的题目，请检查是否为空白页或纯答题卡")
	}
	finalQs := AuditExtractedQuestionsSpatial(assembled, len(pages))

	// The spatial audit uses logical neighbors. From this point all callbacks,
	// stored boxes and page keys refer to the original render, including subpanels.
	for i := range finalQs {
		sourcePages.restore(&finalQs[i])
		// Mark required panels before the bounded worker pool starts.
		prepareVectorPanels(&finalQs[i])
	}
	if in.PyTools != nil {
		runStage2DiagramSynthesis(ctx, in, finalQs)
	}
	for i := range finalQs {
		finalQs[i].protectNestedPanels()
	}
	VerifyExtractedQuestionsShiftLeft(ctx, in.PyTools, finalQs)
	return finalQs, nil
}

// Only the first page can overlap an earlier window. Match its observations
// one-to-one in reading order; a repeated number within one window is a new slot.
func addPaperWindow(byPage [][]ExtractedQuestionRow, start int, batch []ExtractedQuestionRow) {
	previous := byPage[start]
	byPage[start] = nil
	page := start
	for _, q := range batch {
		if q.StemPage != nil {
			page = *q.StemPage
		}
		byPage[page] = append(byPage[page], q)
	}
	if len(previous) == 0 {
		return
	}
	counts := map[string]int{}
	for _, rows := range [][]ExtractedQuestionRow{previous, byPage[start]} {
		for _, q := range rows {
			counts[NormalizeQuestionNo(q.No)]++
		}
	}
	var overlap, unmatched []ExtractedQuestionRow
	for _, q := range byPage[start] {
		key := NormalizeQuestionNo(q.No)
		match := slices.IndexFunc(previous, func(old ExtractedQuestionRow) bool {
			if NormalizeQuestionNo(old.No) != key {
				return false
			}
			// Inferred pages and same-page resets need corroboration from the stem.
			return (counts[key] == 2 && old.StemPage != nil && q.StemPage != nil) || overlapStems(old.StemLatex, q.StemLatex)
		})
		if match < 0 {
			unmatched = append(unmatched, q)
			continue
		}
		overlap = append(overlap, previous[:match]...)
		overlap = append(overlap, unmatched...)
		unmatched = nil
		overlap = append(overlap, MergeExtractedQuestions(previous[match], q))
		previous = previous[match+1:]
	}
	byPage[start] = slices.Concat(overlap, previous, unmatched)
}

func overlapStems(first, second string) bool {
	normalize := func(stem string) string {
		return reMultiSpace.ReplaceAllString(agent.NormalizeLatexForSearch(stem, nil), "")
	}
	a, b := normalize(first), normalize(second)
	if a == "" || b == "" {
		return false
	}
	if strings.HasPrefix(a, b) || strings.HasPrefix(b, a) {
		return true
	}
	// Allow one localized OCR edit affecting at most 10% of the longer stem.
	x, y := []rune(a), []rune(b)
	size := max(len(x), len(y))
	for len(x) > 0 && len(y) > 0 && x[0] == y[0] {
		x, y = x[1:], y[1:]
	}
	for len(x) > 0 && len(y) > 0 && x[len(x)-1] == y[len(y)-1] {
		x, y = x[:len(x)-1], y[:len(y)-1]
	}
	return max(len(x), len(y))*10 <= size
}

var continuedStem = regexp.MustCompile(`^[（(【]?(?:接上页|续上页|上页续|接前页)[】）)]?[：:，,]?\s*`)

func assemblePaperRows(byPage [][]ExtractedQuestionRow) []ExtractedQuestionRow {
	// The grader folds circled numerals to digits while paper storage maps them to parenthesized labels.
	gradedKey := func(no string) string {
		return strings.ToLower(reMultiSpace.ReplaceAllString(norm.NFKC.String(no), ""))
	}
	var rows []ExtractedQuestionRow
	reserved := map[string]bool{}
	for page, batch := range byPage {
		for i, q := range batch {
			key := NormalizeQuestionNo(q.No)
			if i == 0 && page > 0 && len(byPage[page-1]) > 0 && q.StemPage != nil && continuedStem.MatchString(q.StemLatex) {
				prev := &rows[len(rows)-1]
				if prev.StemPage != nil && NormalizeQuestionNo(prev.No) == key && prev.Kind == q.Kind {
					q.StemLatex = prev.StemLatex + "\n" + continuedStem.ReplaceAllString(q.StemLatex, "")
					q.NormalizedText = prev.NormalizedText + " " + q.NormalizedText
					*prev = MergeExtractedQuestions(*prev, q)
					continue
				}
			}
			reserved[key], reserved[gradedKey(q.No)] = true, true
			rows = append(rows, q)
		}
	}
	// Prefix repeats so the outline and grader cannot mistake them for subquestions.
	used := map[string]bool{}
	for i, q := range rows {
		no := q.No
		if used[NormalizeQuestionNo(no)] || used[gradedKey(no)] {
			for seq := 2; ; seq++ {
				prefix := fmt.Sprintf("M%d-", seq)
				no = prefix + sanitizeSafeTrimmed(q.No, 64-len(prefix))
				if !reserved[NormalizeQuestionNo(no)] && !reserved[gradedKey(no)] {
					break
				}
			}
			rows[i].No = no
			reserved[NormalizeQuestionNo(no)], reserved[gradedKey(no)] = true, true
		}
		used[NormalizeQuestionNo(no)], used[gradedKey(no)] = true, true
	}
	return rows
}

// Legacy option panels have no persisted figure kind. Preserve the strictest
// panel policy on the parent after Stage 2, without inventing a stem diagram.
func (q *ExtractedQuestionRow) protectNestedPanels() {
	mixed := q.FigureKind == "illustration"
	include := func(kind string) {
		if kind == "illustration" {
			mixed = true
		}
		if IsProgrammaticDiagramKind(kind) && !IsProgrammaticDiagramKind(q.FigureKind) {
			q.FigureKind, q.FigureMode = kind, "svg"
		}
	}
	for _, p := range q.PartFigures {
		include(p.FigureKind)
	}
	for _, o := range q.OptionFigures {
		include(o.FigureKind)
	}
	if mixed && IsProgrammaticDiagramKind(q.FigureKind) {
		q.FigureVerificationStatus, q.FigureVerificationNote = "rejected", "混合配图需分开核对，待审"
	}
}

func prepareVectorPanels(q *ExtractedQuestionRow) {
	const pending = "矢量图缺失，待审"
	mark := func(status, note *string) {
		if *status != "page_mismatch_warning" {
			*status, *note = "rejected", pending
		}
	}
	if IsProgrammaticDiagramKind(q.FigureKind) {
		q.FigureSvg, q.FigureTikz, q.FigureMode = nil, nil, "svg"
		mark(&q.FigureVerificationStatus, &q.FigureVerificationNote)
	}
	for i := range q.PartFigures {
		p := &q.PartFigures[i]
		if IsProgrammaticDiagramKind(p.FigureKind) {
			for j := range q.Parts {
				if q.Parts[j].ID == p.PartID || NormalizeQuestionNo(q.Parts[j].PartNo) == NormalizeQuestionNo(p.PartNo) {
					q.Parts[j].FigureSvg = nil
				}
			}
			mark(&p.VerificationStatus, &p.VerificationNote)
		}
	}
	for i := range q.OptionFigures {
		o := &q.OptionFigures[i]
		if IsProgrammaticDiagramKind(o.FigureKind) {
			applyOptionSVG(q, o.PartID, o.PartNo, o.OptionKey, nil)
			mark(&o.VerificationStatus, &o.VerificationNote)
		}
	}
}

func (q ExtractedQuestionRow) missingFigure() bool {
	failed := func(status string) bool { return status == "rejected" || status == "page_mismatch_warning" }
	return failed(q.FigureVerificationStatus) ||
		slices.ContainsFunc(q.PartFigures, func(p ExtractedPartFigureMeta) bool { return failed(p.VerificationStatus) }) ||
		slices.ContainsFunc(q.OptionFigures, func(o ExtractedOptionFigureMeta) bool { return failed(o.VerificationStatus) })
}

// Automatic redraw requires a source crop even when the model supplied a spec.
func (in ExtractPaperInput) referenceLoader(page *int, box *[4]float64) func(context.Context) (*agent.PageImage, error) {
	return func(ctx context.Context) (*agent.PageImage, error) {
		if in.CropReferenceImage == nil || page == nil || box == nil || *page < 1 {
			return nil, errors.New("缺少配图原页或裁框，待审")
		}
		return in.CropReferenceImage(ctx, *page, *box)
	}
}

func runStage2DiagramSynthesis(ctx context.Context, in ExtractPaperInput, questions []ExtractedQuestionRow) {
	needsOpt := func(m ExtractedOptionFigureMeta) bool {
		return IsProgrammaticDiagramKind(m.FigureKind) || (m.DiagramSpec != nil && m.FigureKind != "illustration")
	}
	needsPart := func(pf ExtractedPartFigureMeta) bool {
		return IsProgrammaticDiagramKind(pf.FigureKind) || (pf.DiagramSpec != nil && pf.FigureKind != "illustration")
	}

	panelKind := func(kind string) string {
		if IsProgrammaticDiagramKind(kind) {
			return kind
		}
		return "geometry"
	}
	var targets []int
	for i := range questions {
		q := &questions[i]
		stemNeeds := IsProgrammaticDiagramKind(q.FigureKind) || (q.DiagramSpec != nil && q.FigureKind != "illustration" && q.FigureKind != "none")
		if stemNeeds || slices.ContainsFunc(q.OptionFigures, needsOpt) || slices.ContainsFunc(q.PartFigures, needsPart) {
			targets = append(targets, i)
		}
	}
	budget := in.Stage2Budget
	if budget <= 0 {
		budget = stage2DefaultBudget
	}
	deadline := time.Now().Add(budget)
	remTime := func() time.Duration { return time.Until(deadline) }

	synthesize := func(stem, kind string, page *int, box *[4]float64, parts []DiagramPartRef) (*SynthesizeDiagramResult, error) {
		return SynthesizeQuestionDiagram(ctx, SynthesizeDiagramInput{
			Engine: in.Engine, Config: in.Config, PyTools: in.PyTools, OnMeta: in.OnMeta,
			StemLatex: stem, Parts: parts, FigureKind: kind, LoadReferenceImage: in.referenceLoader(page, box),
			AskTimeout: min(diagramAskTimeout, max(5*time.Second, remTime())),
		})
	}

	var cursor, doneCount atomic.Int64
	total := len(targets)
	workers := min(stage2Concurrency, total)

	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for ctx.Err() == nil && remTime() > 0 {
				pos := int(cursor.Add(1) - 1)
				if pos >= total {
					return
				}
				q := &questions[targets[pos]]

				// 1. Stem diagram
				stemNeeds := IsProgrammaticDiagramKind(q.FigureKind) || (q.DiagramSpec != nil && q.FigureKind != "illustration" && q.FigureKind != "none")
				if stemNeeds && remTime() > 0 && q.FigureVerificationStatus != "page_mismatch_warning" {
					var partRefs []DiagramPartRef
					for _, p := range q.Parts {
						partRefs = append(partRefs, DiagramPartRef{PartNo: p.PartNo, StemLatex: p.StemLatex})
					}
					synth, synthErr := synthesize(q.StemLatex, q.FigureKind, q.FigurePage, q.FigureBBox, partRefs)
					if synth != nil {
						q.FigureSvg, q.FigureTikz = &synth.FigureSvg, &synth.FigureTikz
						q.DiagramSpec, q.FigureMode = synth.DiagramSpec, "svg"
						q.FigureVerificationStatus, q.FigureVerificationNote = "unverified", ""
					} else {
						q.DiagramSpec = nil
						if synthErr != nil {
							q.FigureVerificationNote = synthErr.Error()
						}
					}
				}

				// 2. Subquestion (part) diagrams
				for j := range q.PartFigures {
					pf := q.PartFigures[j]
					if pf.VerificationStatus == "page_mismatch_warning" || !needsPart(pf) || remTime() <= 0 {
						continue
					}
					for pIdx := range q.Parts {
						if q.Parts[pIdx].ID != pf.PartID && NormalizeQuestionNo(q.Parts[pIdx].PartNo) != NormalizeQuestionNo(pf.PartNo) {
							continue
						}
						synth, synthErr := synthesize(q.StemLatex+"\n"+q.Parts[pIdx].PartNo+" "+q.Parts[pIdx].StemLatex, panelKind(pf.FigureKind), pf.FigurePage, pf.FigureBBox, nil)
						if synth != nil && synth.FigureSvg != "" {
							q.Parts[pIdx].FigureSvg = &synth.FigureSvg
							q.PartFigures[j].VerificationStatus, q.PartFigures[j].VerificationNote = "unverified", ""
						} else if synthErr != nil {
							q.PartFigures[j].VerificationNote = synthErr.Error()
						}
					}
				}

				// 3. Option diagrams
				for j := range q.OptionFigures {
					om := q.OptionFigures[j]
					if om.VerificationStatus == "page_mismatch_warning" || !needsOpt(om) || remTime() <= 0 {
						continue
					}
					synth, synthErr := synthesize(q.StemLatex+"\n选项 "+om.OptionKey, panelKind(om.FigureKind), om.FigurePage, om.FigureBBox, nil)
					if synth != nil && synth.FigureSvg != "" {
						applyOptionSVG(q, om.PartID, om.PartNo, om.OptionKey, &synth.FigureSvg)
						q.OptionFigures[j].VerificationStatus, q.OptionFigures[j].VerificationNote = "unverified", ""
					} else if synthErr != nil {
						q.OptionFigures[j].VerificationNote = synthErr.Error()
					}
				}

				d := doneCount.Add(1)
				if in.OnProgress != nil {
					in.OnProgress(fmt.Sprintf("正在绘制矢量配图（%d/%d · 第 %s 题）", d, total, q.No))
				}
			}
		}()
	}
	wg.Wait()
}

func applyOptionSVG(q *ExtractedQuestionRow, partID, partNo, optKey string, svg *string) {
	options := q.StructuredOptions
	if partID != "" || partNo != "" {
		idx := slices.IndexFunc(q.Parts, func(p figures.QuestionPart) bool {
			return (partID != "" && p.ID == partID) || (partNo != "" && NormalizeQuestionNo(p.PartNo) == NormalizeQuestionNo(partNo))
		})
		if idx < 0 {
			return
		}
		options = q.Parts[idx].StructuredOptions
	}
	for i := range options {
		if options[i].Key == optKey {
			options[i].FigureSvg = svg
			return
		}
	}
}
