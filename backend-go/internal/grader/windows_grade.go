package grader

import (
	"context"
	"fmt"
	"math"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

// GradeWindow grades a single page window via ReActEngine / AskFunc.
func GradeWindow(
	ctx context.Context,
	input GradingInput,
	pages []agent.PageImage,
	only string,
	scanning bool,
	expectedMaxScore *float64,
) ([]GradedQuestion, *AIMeta, error) {
	scoped := input.Questions
	if only != "" {
		scoped = SelectStandardsForOnly(only, input.Questions)
	}
	effRefs := input.References
	if only != "" {
		if matched := MatchStandard(only, scoped); matched != nil && strings.TrimSpace(matched.AnswerLatex) != "" {
			effRefs = nil
		}
	}
	hasPage1 := only == "" && windowHasPage(pages, 1)
	prompt := ComposeGradingPrompt(GradingPromptInput{
		TemplateBody:                input.PromptBody,
		Instructions:                input.Instructions,
		Standards:                   scoped,
		CalibrationExamples:         input.CalibrationExamples,
		ReferenceText:               input.ReferenceText,
		Only:                        only,
		Scanning:                    scanning,
		ExpectedMaxScore:            expectedMaxScore,
		IncludeFirstPageStudentName: hasPage1,
	})
	allowedPages := make([]int, len(pages))
	allowedSet := make(map[int]bool, len(pages))
	for i, p := range pages {
		allowedPages[i] = p.Page
		allowedSet[p.Page] = true
	}
	rangeLabel := fmt.Sprintf("第 %d–%d 页", pages[0].Page, pages[len(pages)-1].Page)
	if input.OnProgress != nil {
		input.OnProgress("正在批改" + rangeLabel)
	}
	minRes := 0
	if !scanning && only != "" {
		minRes = 1
	}
	maxCrop, maxTurns := 5, min(16, max(7, len(pages)*2+5))
	if only != "" {
		maxCrop, maxTurns = 2, 7
	}
	var capturedMeta *AIMeta
	winWitness := agent.NewMathWitnessSession()
	winCtx := agent.WithMathWitnessSession(ctx, winWitness)
	runRes, err := runAsk(winCtx, input.Ask, input.Engine, agent.RunRequest{
		Config:         input.Config,
		PromptCacheKey: input.PromptCacheKey,
		SystemPrompt:   prompt,
		Pages:          pages,
		References:     effRefs,
		OutputSchema:   gradesOutputSchemaForWindow(hasPage1),
		Tools:          input.Tools,
		ExecuteTool:    input.ExecuteTool,
		ImageDetail:    agent.ImageDetailHigh,
		MaxTurns:       maxTurns,
		ToolBudgets: map[string]int{
			"crop_and_zoom":           maxCrop,
			"verify_geometry_numeric": 2,
			"run_python_math":         3,
			"verify_math":             4,
			"verify_step_chain":       3,
		},
		OnMeta: func(m agent.AIMeta) {
			capturedMeta = AIMetaFromAgent(m)
			if input.OnMeta != nil {
				input.OnMeta(capturedMeta)
			}
		},
		OnProgress: func(text string) {
			if input.OnProgress != nil {
				input.OnProgress(rangeLabel + " · " + text)
			}
		},
		Validate: func(raw any) (any, error) {
			return validateGradesPayload(raw, minRes, scoped, winWitness)
		},
	})
	if err != nil {
		return nil, capturedMeta, err
	}
	if capturedMeta == nil && (runRes.Meta.Model != "" || runRes.Meta.InputTokens > 0 || runRes.Meta.OutputTokens > 0) {
		capturedMeta = AIMetaFromAgent(runRes.Meta)
	}
	payload, ok := runRes.Data.(*rawGradesPayload)
	if !ok {
		payload, err = validateGradesPayload(runRes.Data, minRes, scoped, winWitness)
		if err != nil {
			return nil, capturedMeta, err
		}
	}
	hasStandards := len(scoped) > 0
	if hasPage1 && input.OnDetectedStudentName != nil {
		if rawName := strings.TrimSpace(StripNul(payload.DetectedStudentName)); rawName != "" {
			input.OnDetectedStudentName(rawName)
		}
	}
	if payload.AnswerSheetWithoutStems && !hasStandards && input.OnAnswerSheetDetected != nil {
		notice := strings.TrimSpace(StripNul(payload.AnswerSheetNotice))
		if notice == "" {
			notice = "检测到上传图片疑似为纯答题卡或纯答题纸，缺少原题题干与图形条件，建议先关联题库试卷后再重新批改。"
		}
		input.OnAnswerSheetDetected(notice)
	}
	rows := buildGradedRowsFromPayload(payload.Results, allowedPages, allowedSet, scoped, hasStandards, capturedMeta)
	return rows, capturedMeta, nil
}

func buildGradedRowsFromPayload(
	rawRows []rawGradeRow,
	allowedPages []int,
	allowedSet map[int]bool,
	standards []StandardItem,
	hasStandards bool,
	meta *AIMeta,
) []GradedQuestion {
	rows := make([]GradedQuestion, 0, len(rawRows))
	seenNo := make(map[string]int, len(rawRows))
	for _, r := range rawRows {
		nk := NormalizeQuestionNo(r.QuestionNo)
		seenNo[nk]++
		reportedPage := 1
		if r.Page != nil {
			reportedPage = *r.Page
		}
		pageValid := allowedSet[reportedPage]
		safePage := allowedPages[0]
		if pageValid {
			safePage = reportedPage
		}
		canLocate := (r.Page != nil && *r.Page == safePage) || (r.Page == nil && len(allowedPages) == 1)
		var invalidExtra, validExtra []int
		for _, p := range r.Pages {
			if allowedSet[p] {
				validExtra = append(validExtra, p)
			} else {
				invalidExtra = append(invalidExtra, p)
			}
		}
		var parsedRegions []AnswerRegion
		seenReg := make(map[string]bool)
		var invalidRegPages []int
		for _, item := range r.AnswerRegions {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			box := ClampSlightlyOutOfBoundsBbox(m["bbox"])
			if box == nil {
				continue
			}
			var regPage int
			if rawPg, exists := m["page"]; !exists || rawPg == nil {
				if !canLocate {
					continue
				}
				regPage = safePage
			} else if f, ok := toFiniteFloat(rawPg); ok && math.Trunc(f) == f {
				ip := int(f)
				if !allowedSet[ip] {
					invalidRegPages = append(invalidRegPages, ip)
					continue
				}
				regPage = ip
			} else {
				continue
			}
			kind := "work"
			if k, _ := m["kind"].(string); k == "annotated_figure" {
				kind = "annotated_figure"
			}
			dk := fmt.Sprintf("%d:%g,%g,%g,%g:%s", regPage, box[0], box[1], box[2], box[3], kind)
			if seenReg[dk] {
				continue
			}
			seenReg[dk] = true
			parsedRegions = append(parsedRegions, AnswerRegion{Page: regPage, BBox: *box, Kind: kind})
		}
		allInvalidExtra := append(append([]int(nil), invalidExtra...), invalidRegPages...)
		var dropped []int
		if !pageValid {
			dropped = append(dropped, reportedPage)
		}
		dropped = sortIntsUniq(append(dropped, allInvalidExtra...))

		var anchorY *float64
		if canLocate && r.AnchorY != nil && *r.AnchorY >= 0 && *r.AnchorY <= 1000 {
			v := *r.AnchorY
			anchorY = &v
		}
		if len(parsedRegions) > 0 && anchorY == nil && pageValid {
			for _, rg := range parsedRegions {
				if rg.Page == safePage {
					mid := math.Round(((rg.BBox[1]+rg.BBox[3])/2)*10) / 10
					anchorY = &mid
					break
				}
			}
		}
		normPages := []int{safePage}
		normPages = append(normPages, validExtra...)
		for _, rg := range parsedRegions {
			normPages = append(normPages, rg.Page)
		}
		normPages = sortIntsUniq(normPages)

		rawSlotID := firstNonEmpty(strings.TrimSpace(StripNul(r.SlotID)), strings.TrimSpace(StripNul(r.SlotIDAlt)))
		var std *StandardItem
		boundSlotID := ""
		if hit := matchStandardByExactSlotID(rawSlotID, standards); hit != nil {
			std = hit
			boundSlotID = hit.PaperItemID
		} else {
			std, _ = matchWindowRowStandard(r.QuestionNo, seenNo[nk], standards)
		}
		badFree := std == nil && (r.MaxScore < 0 || r.MaxScore > MaxScoreLimit ||
			(r.Score != nil && (*r.Score < 0 || *r.Score > r.MaxScore || *r.Score > MaxScoreLimit)))
		needsRev := r.NeedsReview || r.Verdict == "review" || r.Score == nil || !pageValid || len(allInvalidExtra) > 0 || badFree
		finalVerdict, finalScore, finalMax := r.Verdict, r.Score, r.MaxScore
		if badFree {
			finalVerdict, finalScore, finalMax = "review", nil, math.Min(MaxScoreLimit, math.Max(0, r.MaxScore))
		}
		var finalErrTag *string
		if finalVerdict != "correct" && r.ErrorTag != nil && reValidErrorTag[*r.ErrorTag] {
			t := *r.ErrorTag
			finalErrTag = &t
		}
		var excerpt *string
		if !hasStandards && std == nil && (finalVerdict != "correct" || needsRev) {
			rawEx := strings.TrimSpace(StripNul(derefStr(r.WrongExcerptLatex)))
			if rawEx != "" {
				excerpt = &rawEx
			}
		}
		var figBox *[4]float64
		var figPage *int
		if !hasStandards && std == nil && (finalVerdict != "correct" || needsRev) {
			var fp int
			hasFP := false
			if r.FigurePage != nil {
				fp, hasFP = *r.FigurePage, true
			} else if canLocate {
				fp, hasFP = safePage, true
			}
			if hasFP && allowedSet[fp] {
				if fb := ClampSlightlyOutOfBoundsBbox(r.FigureBBox); fb != nil {
					figBox, figPage = fb, &fp
				}
			}
		}
		var commentLines []string
		if c := strings.TrimSpace(StripNul(r.Comment)); c != "" {
			commentLines = append(commentLines, c)
		}
		if !pageValid {
			commentLines = append(commentLines, fmt.Sprintf("模型标注页码(%d)超出范围，已暂定第 %d 页，请核对", reportedPage, safePage))
		}
		if len(allInvalidExtra) > 0 {
			commentLines = append(commentLines, fmt.Sprintf("模型标注跨页页码(%v)超出范围，已过滤，请核对", sortIntsUniq(allInvalidExtra)))
		}
		if badFree {
			commentLines = append(commentLines, fmt.Sprintf("模型得分(%s/%g)异常，请人工核对", fmtScore(r.Score), r.MaxScore))
		}
		status := "ok"
		var qToTeacher string
		var alts []ReadingOption
		if needsRev {
			status = "needs_review"
			qToTeacher = TruncateRunes(strings.TrimSpace(StripNul(r.QuestionToTeacher)), 500)
			alts = r.Alternatives
		}
		rows = append(rows, GradedQuestion{
			AIMeta: meta, PaperItemID: boundSlotID, QuestionNo: r.QuestionNo, Page: safePage, Pages: normPages, AnchorY: anchorY,
			AnswerRegions: parsedRegions, SelectedOption: NormalizeSelectedOption(r.SelectedOption),
			PartResults: convertRawPartResults(r.PartResults), Verdict: finalVerdict, Score: finalScore,
			MaxScore: finalMax, Status: status, PrimaryStatus: status, StudentAnswerLatex: StripNul(r.StudentAnswerLatex),
			StudentSteps: cleanStringSlice(r.StudentSteps), StepScores: convertRawStepScores(r.StepScores),
			ErrorTag: finalErrTag, Comment: strings.Join(commentLines, "\n"), WrongExcerptLatex: excerpt,
			FigureBBox: figBox, FigurePage: figPage, QuestionToTeacher: qToTeacher, Alternatives: alts,
			HasIncompletePages: len(dropped) > 0, DroppedPages: dropped,
		})
	}
	synthesizeFallbackRegions(rows)
	return rows
}

func synthesizeFallbackRegions(rows []GradedQuestion) {
	type expBox struct {
		idx  int
		bbox [4]float64
	}
	type fbAnchor struct {
		idx     int
		anchorY float64
	}
	expByPage := make(map[int][]expBox)
	fbByPage := make(map[int][]fbAnchor)
	for i, row := range rows {
		if len(row.AnswerRegions) > 0 {
			for _, rg := range row.AnswerRegions {
				if rg.Kind != "annotated_figure" {
					expByPage[rg.Page] = append(expByPage[rg.Page], expBox{idx: i, bbox: rg.BBox})
				}
			}
		} else if row.AnchorY != nil && !math.IsNaN(*row.AnchorY) && !math.IsInf(*row.AnchorY, 0) {
			fbByPage[row.Page] = append(fbByPage[row.Page], fbAnchor{idx: i, anchorY: *row.AnchorY})
		}
	}
	type pending struct {
		idx int
		reg AnswerRegion
	}
	var toAdd []pending
	for i, row := range rows {
		if len(row.AnswerRegions) > 0 || row.AnchorY == nil || math.IsNaN(*row.AnchorY) || math.IsInf(*row.AnchorY, 0) {
			continue
		}
		exps := expByPage[row.Page]
		boxes := make([][4]float64, len(exps))
		for k, e := range exps {
			boxes[k] = e.bbox
		}
		twoCol := IsTwoColumnPageLayout(boxes)
		var neighbors []FallbackNeighborBounds
		for _, e := range exps {
			if e.idx == i || (twoCol && e.bbox[2]-e.bbox[0] < 550) {
				continue
			}
			bY := e.bbox[3]
			neighbors = append(neighbors, FallbackNeighborBounds{TopY: e.bbox[1], BottomY: &bY})
		}
		if !twoCol {
			for _, fb := range fbByPage[row.Page] {
				if fb.idx == i {
					continue
				}
				mid := (*row.AnchorY + fb.anchorY) / 2
				if fb.anchorY > *row.AnchorY {
					neighbors = append(neighbors, FallbackNeighborBounds{TopY: mid})
				} else if fb.anchorY < *row.AnchorY {
					m := mid
					neighbors = append(neighbors, FallbackNeighborBounds{TopY: fb.anchorY, BottomY: &m})
				}
			}
		}
		isCompact := row.SelectedOption != nil || (len(row.StudentSteps) == 0 && len(row.PartResults) == 0 && row.MaxScore <= 5)
		toAdd = append(toAdd, pending{idx: i, reg: SynthesizeClampedAnchorRegion(row.Page, *row.AnchorY, isCompact, neighbors)})
	}
	for _, p := range toAdd {
		rows[p.idx].AnswerRegions = append(rows[p.idx].AnswerRegions, p.reg)
	}
}
