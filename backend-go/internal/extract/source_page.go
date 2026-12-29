package extract

import (
	"context"
	"encoding/json"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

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
	discardModelArtwork(q)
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

// Stage 1 describes locations only. Even unlocated nested options must not
// carry model-supplied vector markup around the rendering and review gates.
func discardModelArtwork(q *ExtractedQuestionRow) {
	q.FigureSvg, q.FigureTikz = nil, nil
	if IsProgrammaticDiagramKind(q.FigureKind) {
		q.DiagramSpec = nil
	}
	for i := range q.StructuredOptions {
		q.StructuredOptions[i].FigureSvg = nil
	}
	for i := range q.Parts {
		part := &q.Parts[i]
		part.FigureSvg = nil
		for j := range part.StructuredOptions {
			part.StructuredOptions[j].FigureSvg = nil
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
	sortCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	res, err := engine.Run(sortCtx, agent.RunRequest{
		Config:       cfg,
		SystemPrompt: sys,
		Pages:        pages,
		OutputSchema: schema,
		ImageDetail:  agent.ImageDetailLow,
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
