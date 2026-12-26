package extract

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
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
	systemPrompt := prompts.ComposeExtractPrompt(in.PromptBody, "")
	schema := extractPaperOutputSchema()
	hasOfficialRefs := len(in.References) > 0

	windows := BuildExtractionWindows(pages)
	rowMap := make(map[string]ExtractedQuestionRow)
	var rowOrder []string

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
			Config:          in.Config,
			SystemPrompt:    systemPrompt,
			Pages:           win,
			References:      in.References,
			PageLabelPrefix: "试卷原卷",
			OutputSchema:    schema,
			ImageDetail:     agent.ImageDetailHigh,
			OnMeta:          in.OnMeta,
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
				next := make([][]agent.PageImage, 0, len(windows)+2)
				next = append(next, win[:mid], win[mid:])
				next = append(next, windows...)
				windows = next
				continue
			}
			return nil, err
		}

		batch := res.Data.([]ExtractedQuestionRow)
		for _, q := range batch {
			key := NormalizeQuestionNo(q.No)
			if existing, ok := rowMap[key]; ok {
				rowMap[key] = MergeExtractedQuestions(existing, q)
			} else {
				rowMap[key] = q
				rowOrder = append(rowOrder, key)
			}
		}
	}

	if len(rowMap) == 0 {
		return nil, errors.New("未在原卷中识别到可提取的题目，请检查是否为空白页或纯答题卡")
	}

	assembled := make([]ExtractedQuestionRow, 0, len(rowOrder))
	for _, k := range rowOrder {
		assembled = append(assembled, rowMap[k])
	}
	finalQs := AuditExtractedQuestionsSpatial(SortExtractedQuestionsNaturally(assembled), len(pages))

	// The spatial audit uses logical neighbors. From this point all callbacks,
	// stored boxes and page keys refer to the original render, including subpanels.
	for i := range finalQs {
		sourcePages.restore(&finalQs[i])
	}
	// Mark required panels before the bounded worker pool starts. Timeouts and
	// exhausted budgets must leave a recoverable, explicitly incomplete question.
	for i := range finalQs {
		prepareVectorPanels(&finalQs[i])
	}
	if in.PyTools != nil {
		runStage2DiagramSynthesis(ctx, in, finalQs)
	}
	for i := range finalQs {
		finalQs[i].protectNestedPanels()
	}
	return finalQs, nil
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
	if failed(q.FigureVerificationStatus) {
		return true
	}
	for _, p := range q.PartFigures {
		if failed(p.VerificationStatus) {
			return true
		}
	}
	for _, o := range q.OptionFigures {
		if failed(o.VerificationStatus) {
			return true
		}
	}
	return false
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

	var targets []int
	for i := range questions {
		q := &questions[i]
		stemNeeds := IsProgrammaticDiagramKind(q.FigureKind) || (q.DiagramSpec != nil && q.FigureKind != "illustration" && q.FigureKind != "none")
		optNeeds := false
		for j := range q.OptionFigures {
			om := q.OptionFigures[j]
			if needsOpt(om) {
				optNeeds = true
				break
			}
		}
		partNeeds := false
		for j := range q.PartFigures {
			pf := q.PartFigures[j]
			if needsPart(pf) {
				partNeeds = true
				break
			}
		}
		if stemNeeds || optNeeds || partNeeds {
			targets = append(targets, i)
		}
	}
	if len(targets) == 0 {
		return
	}

	budget := in.Stage2Budget
	if budget <= 0 {
		budget = stage2DefaultBudget
	}
	deadline := time.Now().Add(budget)
	remTime := func() time.Duration { return time.Until(deadline) }

	var cursor atomic.Int64
	var doneCount atomic.Int64
	total := len(targets)
	workers := min(stage2Concurrency, total)

	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for {
				if ctx.Err() != nil || remTime() <= 0 {
					return
				}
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
					loadRef := in.referenceLoader(q.FigurePage, q.FigureBBox)
					fk := q.FigureKind
					if fk == "none" {
						fk = "geometry"
					}
					synth, synthErr := SynthesizeQuestionDiagram(ctx, SynthesizeDiagramInput{
						Engine: in.Engine, Config: in.Config, PyTools: in.PyTools,
						StemLatex: q.StemLatex, Parts: partRefs, FigureKind: fk,
						LoadReferenceImage: loadRef,
						AskTimeout:         min(diagramAskTimeout, max(5*time.Second, remTime())),
						OnMeta:             in.OnMeta,
					})
					if synth != nil {
						svg, tikz := synth.FigureSvg, synth.FigureTikz
						q.FigureSvg = &svg
						q.FigureTikz = &tikz
						q.DiagramSpec = synth.DiagramSpec
						q.FigureMode = "svg"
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
					loadRef := in.referenceLoader(pf.FigurePage, pf.FigureBBox)
					fk := pf.FigureKind
					if !IsProgrammaticDiagramKind(fk) {
						fk = "geometry"
					}
					for pIdx := range q.Parts {
						if q.Parts[pIdx].ID != pf.PartID && NormalizeQuestionNo(q.Parts[pIdx].PartNo) != NormalizeQuestionNo(pf.PartNo) {
							continue
						}
						synth, synthErr := SynthesizeQuestionDiagram(ctx, SynthesizeDiagramInput{
							Engine: in.Engine, Config: in.Config, PyTools: in.PyTools,
							StemLatex:  q.StemLatex + "\n" + q.Parts[pIdx].PartNo + " " + q.Parts[pIdx].StemLatex,
							FigureKind: fk, LoadReferenceImage: loadRef,
							AskTimeout: min(diagramAskTimeout, max(5*time.Second, remTime())),
							OnMeta:     in.OnMeta,
						})
						if synth != nil && synth.FigureSvg != "" {
							svg := synth.FigureSvg
							q.Parts[pIdx].FigureSvg = &svg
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
					loadRef := in.referenceLoader(om.FigurePage, om.FigureBBox)
					fk := om.FigureKind
					if !IsProgrammaticDiagramKind(fk) {
						fk = "geometry"
					}
					synth, synthErr := SynthesizeQuestionDiagram(ctx, SynthesizeDiagramInput{
						Engine: in.Engine, Config: in.Config, PyTools: in.PyTools,
						StemLatex:  q.StemLatex + "\n选项 " + om.OptionKey,
						FigureKind: fk, LoadReferenceImage: loadRef,
						AskTimeout: min(diagramAskTimeout, max(5*time.Second, remTime())),
						OnMeta:     in.OnMeta,
					})
					if synth != nil && synth.FigureSvg != "" {
						svg := synth.FigureSvg
						applyOptionSVG(q, om.PartID, om.PartNo, om.OptionKey, &svg)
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
	if partID != "" || partNo != "" {
		for pIdx := range q.Parts {
			if (partID != "" && q.Parts[pIdx].ID == partID) || (partNo != "" && NormalizeQuestionNo(q.Parts[pIdx].PartNo) == NormalizeQuestionNo(partNo)) {
				for oIdx := range q.Parts[pIdx].StructuredOptions {
					if q.Parts[pIdx].StructuredOptions[oIdx].Key == optKey {
						q.Parts[pIdx].StructuredOptions[oIdx].FigureSvg = svg
						return
					}
				}
			}
		}
		return
	}
	for oIdx := range q.StructuredOptions {
		if q.StructuredOptions[oIdx].Key == optKey {
			q.StructuredOptions[oIdx].FigureSvg = svg
			return
		}
	}
}

// Source identity is the immutable one-based rendered page, not the upload
// file index (one PDF may produce several pages).
type sourcePageMap map[int]int

func numberLogicalPages(pages []agent.PageImage) sourcePageMap {
	sources := make(sourcePageMap, len(pages))
	for i := range pages {
		sources[i+1] = pages[i].Page
		pages[i].Page = i + 1
	}
	return sources
}

func (sources sourcePageMap) restore(q *ExtractedQuestionRow) {
	original := func(page *int) *int {
		if page == nil {
			return nil
		}
		if src, ok := sources[*page]; ok {
			return &src
		}
		return page
	}
	q.StemPage = original(q.StemPage)
	q.FigurePage = original(q.FigurePage)
	for i := range q.AnswerEvidencePages {
		if src, ok := sources[q.AnswerEvidencePages[i]]; ok {
			q.AnswerEvidencePages[i] = src
		}
	}
	for i := range q.PartFigures {
		p := &q.PartFigures[i]
		p.FigurePage = original(p.FigurePage)
	}
	for i := range q.OptionFigures {
		o := &q.OptionFigures[i]
		o.FigurePage = original(o.FigurePage)
	}
}

func sortExamPagesSilently(ctx context.Context, engine *agent.ReActEngine, cfg agent.ModelConfig, pages []agent.PageImage, onMeta func(agent.AIMeta)) ([]agent.PageImage, bool) {
	if engine == nil || len(pages) <= 1 || len(pages) > 12 {
		return pages, false
	}
	sys := "你是试卷页序识别助手。请根据卷头标题、页脚页码与题号连续性，对全部输入图像返回逻辑页序 order（0-based 原始下标排列）。完成后调用 submit_result 提交。"
	schema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"order": map[string]any{"type": "array", "items": map[string]any{"type": "integer"}},
		},
		"required": []string{"order"},
	}
	sortCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	res, err := engine.Run(sortCtx, agent.RunRequest{
		Config:       cfg,
		SystemPrompt: sys,
		Pages:        pages,
		OutputSchema: schema,
		ImageDetail:  agent.ImageDetailLow,
		MaxThinking:  "low",
		MaxTokens:    1024,
		OnMeta:       onMeta,
	})
	if err != nil {
		return pages, false
	}
	b, _ := json.Marshal(res.Data)
	var parsed struct {
		Order []int `json:"order"`
	}
	if err := json.Unmarshal(b, &parsed); err != nil || len(parsed.Order) != len(pages) {
		return pages, false
	}
	seen := make(map[int]bool, len(pages))
	reordered := make([]agent.PageImage, 0, len(pages))
	for _, idx := range parsed.Order {
		if idx < 0 || idx >= len(pages) || seen[idx] {
			return pages, false
		}
		seen[idx] = true
		reordered = append(reordered, pages[idx])
	}
	return reordered, true
}
