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

	if in.PyTools != nil {
		runStage2DiagramSynthesis(ctx, in, finalQs)
	}
	return finalQs, nil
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
		for _, om := range q.OptionFigures {
			if needsOpt(om) {
				optNeeds = true
				break
			}
		}
		partNeeds := false
		for _, pf := range q.PartFigures {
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
				if stemNeeds && remTime() > 0 {
					var partRefs []DiagramPartRef
					for _, p := range q.Parts {
						partRefs = append(partRefs, DiagramPartRef{PartNo: p.PartNo, StemLatex: p.StemLatex})
					}
					var loadRef func(context.Context) (*agent.PageImage, error)
					if in.CropReferenceImage != nil && q.FigureBBox != nil && q.FigurePage != nil && q.FigureVerificationStatus != "page_mismatch_warning" {
						pg, box := *q.FigurePage, *q.FigureBBox
						loadRef = func(c context.Context) (*agent.PageImage, error) {
							return in.CropReferenceImage(c, pg, box)
						}
					}
					fk := q.FigureKind
					if fk == "none" {
						fk = "geometry"
					}
					synth, _ := SynthesizeQuestionDiagram(ctx, SynthesizeDiagramInput{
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
					} else {
						q.DiagramSpec = nil
						if q.FigureBBox != nil && q.FigureMode == "svg" {
							q.FigureMode = "auto"
						}
					}
				}

				// 2. Subquestion (part) diagrams
				for _, pf := range q.PartFigures {
					if !needsPart(pf) || remTime() <= 0 {
						continue
					}
					var loadRef func(context.Context) (*agent.PageImage, error)
					if in.CropReferenceImage != nil && pf.FigureBBox != nil && pf.FigurePage != nil && pf.VerificationStatus != "page_mismatch_warning" {
						pg, box := *pf.FigurePage, *pf.FigureBBox
						loadRef = func(c context.Context) (*agent.PageImage, error) {
							return in.CropReferenceImage(c, pg, box)
						}
					}
					fk := pf.FigureKind
					if !IsProgrammaticDiagramKind(fk) {
						fk = "geometry"
					}
					for pIdx := range q.Parts {
						if q.Parts[pIdx].ID != pf.PartID && NormalizeQuestionNo(q.Parts[pIdx].PartNo) != NormalizeQuestionNo(pf.PartNo) {
							continue
						}
						synth, _ := SynthesizeQuestionDiagram(ctx, SynthesizeDiagramInput{
							Engine: in.Engine, Config: in.Config, PyTools: in.PyTools,
							StemLatex:  q.StemLatex + "\n" + q.Parts[pIdx].PartNo + " " + q.Parts[pIdx].StemLatex,
							FigureKind: fk, LoadReferenceImage: loadRef,
							AskTimeout: min(diagramAskTimeout, max(5*time.Second, remTime())),
							OnMeta:     in.OnMeta,
						})
						if synth != nil && synth.FigureSvg != "" {
							svg := synth.FigureSvg
							q.Parts[pIdx].FigureSvg = &svg
						}
					}
				}

				// 3. Option diagrams
				for _, om := range q.OptionFigures {
					if !needsOpt(om) || remTime() <= 0 {
						continue
					}
					var loadRef func(context.Context) (*agent.PageImage, error)
					if in.CropReferenceImage != nil && om.FigureBBox != nil && om.FigurePage != nil && om.VerificationStatus != "page_mismatch_warning" {
						pg, box := *om.FigurePage, *om.FigureBBox
						loadRef = func(c context.Context) (*agent.PageImage, error) {
							return in.CropReferenceImage(c, pg, box)
						}
					}
					fk := om.FigureKind
					if !IsProgrammaticDiagramKind(fk) {
						fk = "geometry"
					}
					synth, _ := SynthesizeQuestionDiagram(ctx, SynthesizeDiagramInput{
						Engine: in.Engine, Config: in.Config, PyTools: in.PyTools,
						StemLatex:  q.StemLatex + "\n选项 " + om.OptionKey,
						FigureKind: fk, LoadReferenceImage: loadRef,
						AskTimeout: min(diagramAskTimeout, max(5*time.Second, remTime())),
						OnMeta:     in.OnMeta,
					})
					if synth != nil && synth.FigureSvg != "" {
						svg := synth.FigureSvg
						applyOptionSVG(q, om.PartID, om.PartNo, om.OptionKey, &svg)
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
	for i, idx := range parsed.Order {
		if idx < 0 || idx >= len(pages) || seen[idx] {
			return pages, false
		}
		seen[idx] = true
		p := pages[idx]
		p.Page = i + 1
		reordered = append(reordered, p)
	}
	return reordered, true
}
