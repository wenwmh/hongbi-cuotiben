package grader

import (
	"context"
	"errors"
	"math"
	"sort"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

// RegradeTarget mirrors packages/pi-grader/src/grading.ts RegradeTarget.
type RegradeTarget struct {
	QuestionNo       string
	Page             int
	Pages            []int
	PageKnown        *bool
	PageCount        *int
	ExpectedMaxScore *float64
	LoadPages        func(ctx context.Context, pageNums []int) ([]agent.PageImage, error)
}

func assertRegradeChunkBytes(chunk []agent.PageImage) error {
	total := 0
	for _, p := range chunk {
		total += int(math.Ceil(float64(len(p.Data)*3) / 4.0))
	}
	if total > RegradeSingleMaxBytes {
		return errors.New("单题重批单次加载原卷图片超出 20MB 安全上限，已转人工复核")
	}
	return nil
}

func attachWindowMetasToRow(row GradedQuestion, metas []*AIMeta) GradedQuestion {
	acc := row.AIMeta
	for _, m := range metas {
		acc = MergeAIMetaCalls(acc, m)
	}
	row.AIMeta = acc
	return row
}

// RegradeSingleQuestion mirrors packages/pi-grader/src/grading.ts regradeSingleQuestion.
func RegradeSingleQuestion(ctx context.Context, input GradingInput, target RegradeTarget) (*GradedQuestion, error) {
	targetKey := NormalizeQuestionNo(target.QuestionNo)
	targetBare := StripQuestionDecor(target.QuestionNo)
	parsedTarget := ParseHierarchicalQuestionNo(target.QuestionNo)
	directStd := MatchStandard(target.QuestionNo, input.Questions)

	var derivedPartStd *StandardItem
	if directStd == nil && parsedTarget.SubLabel != "" {
		if parentStd := MatchStandard(parsedTarget.ParentNo, input.Questions); parentStd != nil {
			subKey := NormalizeQuestionNo(parsedTarget.SubLabel)
			for _, p := range parentStd.Parts {
				if NormalizeQuestionNo(p.PartNo) == subKey {
					derivedPartStd = &StandardItem{No: target.QuestionNo, MaxScore: p.MaxScore, Rubric: p.Rubric}
					break
				}
			}
		}
	}
	effectiveStd := directStd
	if effectiveStd == nil {
		effectiveStd = derivedPartStd
	}
	if effectiveStd == nil && target.ExpectedMaxScore != nil {
		effectiveStd = &StandardItem{No: target.QuestionNo, MaxScore: *target.ExpectedMaxScore}
	}
	var expectedMax *float64
	if effectiveStd != nil {
		v := effectiveStd.MaxScore
		expectedMax = &v
	}

	allowBareMatch := targetBare != ""
	for _, q := range input.Questions {
		if NormalizeQuestionNo(q.No) != targetKey && StripQuestionDecor(q.No) == targetBare {
			allowBareMatch = false
			break
		}
	}

	pickTarget := func(rows []GradedQuestion) *GradedQuestion {
		for i := range rows {
			if NormalizeQuestionNo(rows[i].QuestionNo) == targetKey {
				cp := rows[i]
				return &cp
			}
		}
		if allowBareMatch {
			for i := range rows {
				if StripQuestionDecor(rows[i].QuestionNo) == targetBare {
					cp := rows[i]
					return &cp
				}
			}
		}
		if parsedTarget.SubLabel != "" {
			subKey := NormalizeQuestionNo(parsedTarget.SubLabel)
			for _, parentRow := range rows {
				if len(parentRow.PartResults) == 0 {
					continue
				}
				if NormalizeQuestionNo(parentRow.QuestionNo) != parsedTarget.NormParentNo &&
					StripQuestionDecor(parentRow.QuestionNo) != StripQuestionDecor(parsedTarget.ParentNo) {
					continue
				}
				for _, pr := range parentRow.PartResults {
					if NormalizeQuestionNo(pr.PartNo) != subKey {
						continue
					}
					maxSc := pr.MaxScore
					if maxSc <= 0 && effectiveStd != nil {
						maxSc = effectiveStd.MaxScore
					}
					if maxSc <= 0 {
						maxSc = parentRow.MaxScore
					}
					st := "ok"
					if parentRow.Status == "needs_review" || pr.Verdict == "review" || pr.Score == nil {
						st = "needs_review"
					}
					res := parentRow
					res.QuestionNo = target.QuestionNo
					res.PartResults = nil
					res.Verdict = pr.Verdict
					res.Score = pr.Score
					res.MaxScore = maxSc
					res.StudentAnswerLatex = pr.StudentAnswerLatex
					res.StudentSteps = pr.StudentSteps
					res.StepScores = pr.StepScores
					res.ErrorTag = pr.ErrorTag
					res.Comment = firstNonEmpty(pr.Comment, parentRow.Comment)
					res.Status = st
					return &res
				}
			}
		}
		if directStd != nil && len(directStd.Parts) > 0 {
			var childRows []GradedQuestion
			for _, r := range rows {
				p := ParseHierarchicalQuestionNo(r.QuestionNo)
				if p.SubLabel != "" && MatchStandard(p.ParentNo, []StandardItem{*directStd}) != nil {
					childRows = append(childRows, r)
				}
			}
			if len(childRows) > 0 {
				folded := FoldFlatRowsIntoCompositeParent(*directStd, childRows)
				return &folded
			}
		}
		return nil
	}

	pageKnown := target.PageKnown == nil || *target.PageKnown
	loadChunk := func(pageNums []int) ([]agent.PageImage, error) {
		if target.LoadPages != nil && (len(input.Pages) == 0 || !pageKnown) {
			return target.LoadPages(ctx, pageNums)
		}
		set := make(map[int]bool, len(pageNums))
		for _, n := range pageNums {
			set[n] = true
		}
		var out []agent.PageImage
		for _, p := range input.Pages {
			if set[p.Page] {
				out = append(out, p)
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Page < out[j].Page })
		return out, nil
	}

	if !pageKnown {
		var allNums []int
		if target.LoadPages != nil && target.PageCount != nil {
			allNums = make([]int, *target.PageCount)
			for i := range allNums {
				allNums[i] = i + 1
			}
		} else {
			allNums = make([]int, len(input.Pages))
			for i, p := range input.Pages {
				allNums[i] = p.Page
			}
		}
		scanWindows, err := Windows(allNums, WindowOptions{HighRes: input.HighRes})
		if err != nil {
			return nil, err
		}
		var windowMetas []*AIMeta
		var bestHit *GradedQuestion
		for idx, pageNums := range scanWindows {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			chunk, err := loadChunk(pageNums)
			if err != nil {
				return nil, err
			}
			if len(chunk) == 0 {
				continue
			}
			if err := assertRegradeChunkBytes(chunk); err != nil {
				return nil, err
			}
			rows, meta, err := GradeWindow(ctx, input, chunk, target.QuestionNo, true, expectedMax)
			if err != nil {
				return nil, err
			}
			if meta != nil {
				windowMetas = append(windowMetas, meta)
			}
			if hit := pickTarget(rows); hit != nil {
				hit.QuestionNo = target.QuestionNo
				if bestHit != nil {
					m := MergeDuplicateQuestion(*bestHit, *hit)
					bestHit = &m
				} else {
					bestHit = hit
				}
				if idx+1 >= len(scanWindows) {
					break
				}
				nextSet := make(map[int]bool)
				for _, n := range scanWindows[idx+1] {
					nextSet[n] = true
				}
				currLast := pageNums[len(pageNums)-1]
				hitPages := bestHit.Pages
				if len(hitPages) == 0 {
					hitPages = []int{bestHit.Page}
				}
				touchesNext := false
				for _, p := range hitPages {
					if nextSet[p] || p >= currLast {
						touchesNext = true
						break
					}
				}
				if !touchesNext {
					break
				}
			} else if bestHit != nil {
				break
			}
		}
		if bestHit == nil {
			return nil, errors.New("模型未在原卷中找到对应题号")
		}
		res := CheckStandard(attachWindowMetasToRow(*bestHit, windowMetas), effectiveStd)
		return &res, nil
	}

	maxPage := 0
	if target.PageCount != nil {
		maxPage = *target.PageCount
	} else {
		for _, p := range input.Pages {
			if p.Page > maxPage {
				maxPage = p.Page
			}
		}
	}
	var known []int
	candidates := append([]int{target.Page}, target.Pages...)
	for _, p := range candidates {
		if p >= 1 && (maxPage == 0 || p <= maxPage) {
			known = append(known, p)
		}
	}
	if len(known) == 0 {
		clamped := max(1, target.Page)
		if maxPage > 0 && clamped > maxPage {
			clamped = maxPage
		}
		known = []int{clamped}
	}
	known = sortIntsUniq(known)
	var expanded []int
	for _, p := range known {
		for _, nb := range []int{p - 1, p, p + 1} {
			if nb >= 1 && (maxPage == 0 || nb <= maxPage) {
				expanded = append(expanded, nb)
			}
		}
	}
	targetNums := sortIntsUniq(expanded)
	if len(targetNums) == 0 {
		return nil, errors.New("原卷页不存在")
	}
	pageChunks := [][]int{targetNums}
	if len(targetNums) > RegradeSingleMaxPages {
		var err error
		pageChunks, err = Windows(targetNums, WindowOptions{HighRes: true})
		if err != nil {
			return nil, err
		}
	}
	isMulti := len(pageChunks) > 1
	var windowMetas []*AIMeta
	var bestHit *GradedQuestion
	loadedAny := false
	for _, pageNums := range pageChunks {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk, err := loadChunk(pageNums)
		if err != nil {
			return nil, err
		}
		if len(chunk) == 0 {
			continue
		}
		loadedAny = true
		if err := assertRegradeChunkBytes(chunk); err != nil {
			return nil, err
		}
		rows, meta, err := GradeWindow(ctx, input, chunk, target.QuestionNo, isMulti, expectedMax)
		if err != nil {
			return nil, err
		}
		if meta != nil {
			windowMetas = append(windowMetas, meta)
		}
		if hit := pickTarget(rows); hit != nil {
			hit.QuestionNo = target.QuestionNo
			if bestHit != nil {
				m := MergeDuplicateQuestion(*bestHit, *hit)
				bestHit = &m
			} else {
				bestHit = hit
			}
		}
	}
	if !loadedAny {
		return nil, errors.New("原卷页不存在")
	}
	if bestHit == nil {
		return nil, errors.New("模型重批未返回目标题号")
	}
	res := CheckStandard(attachWindowMetasToRow(*bestHit, windowMetas), effectiveStd)
	return &res, nil
}
