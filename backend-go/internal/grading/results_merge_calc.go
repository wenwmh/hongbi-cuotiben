package grading

import (
	"fmt"
	"math"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type mergedResultData struct {
	page           int
	pages          []int
	anchorY        *float64
	regs           []AnswerRegion
	steps          []string
	stepScores     []StepScoreItem
	stepOverridden bool
	maxScore       float64
	score          *float64
	verdict        string
	status         string
	ansLatex       string
	comment        string
	wrongExcerpt   *string
	errorTag       *string
	retiredSlices  []releasedSliceEntry
}

func unlocatedForEdit(r sqlcgen.QuestionResult) bool {
	return grader.IsUnlocatedOmission(isNullJSON(r.AiMeta), r.TeacherOverridden, r.AnchorY, r.Score, r.Verdict, parseIntSlice(r.Pages), r.Comment)
}

func computeMergedResultData(picked []sqlcgen.QuestionResult, subPageCount int, reqMaxScore *float64) (mergedResultData, error) {
	first := picked[0]
	var located []sqlcgen.QuestionResult
	for _, p := range picked {
		if !unlocatedForEdit(p) {
			located = append(located, p)
		}
	}
	mergedPage := int(first.Page)
	var mergedPages []int
	var mergedAnchorY *float64
	if len(located) == 0 {
		mergedPages = []int{}
	} else {
		var rawP []int
		for _, p := range located {
			ps := parseIntSlice(p.Pages)
			if len(ps) == 0 {
				rawP = append(rawP, int(p.Page))
			} else {
				rawP = append(rawP, ps...)
			}
		}
		var pErr error
		mergedPage, mergedPages, mergedAnchorY, pErr = normalizeResultPages(int(located[0].Page), rawP, subPageCount, located[0].AnchorY)
		if pErr != nil {
			return mergedResultData{}, pErr
		}
	}

	var mergedSteps []string
	var mergedStepScores []StepScoreItem
	var retiredSlices []releasedSliceEntry
	var mergedRegs []AnswerRegion
	seenReg := make(map[string]bool)
	var maxScoreSum, scoreAcc float64
	allHaveScore := true
	anyStepOverridden := false
	anyMissingSteps := false
	var ansParts, cmtParts, excParts []string
	var firstErrTag *string

	for _, p := range picked {
		mergedSteps = append(mergedSteps, parseStringSlice(p.StudentSteps)...)
		ss := parseStepScores(p.StepScores)
		mergedStepScores = append(mergedStepScores, ss...)
		if p.StepScoresOverridden {
			anyStepOverridden = true
		}
		if len(ss) == 0 && (p.Score == nil || *p.Score > 0 || p.MaxScore > 0) {
			anyMissingSteps = true
		}
		if p.AnswerSliceKey != nil && *p.AnswerSliceKey != "" {
			retiredSlices = append(retiredSlices, releasedSliceEntry{Key: *p.AnswerSliceKey, ResultID: p.ID})
		}
		maxScoreSum += p.MaxScore
		if p.Score == nil {
			allHaveScore = false
		} else {
			scoreAcc += *p.Score
		}
		if p.StudentAnswerLatex != "" {
			ansParts = append(ansParts, p.StudentAnswerLatex)
		}
		if p.Comment != "" {
			cmtParts = append(cmtParts, p.Comment)
		}
		if p.WrongExcerptLatex != nil && *p.WrongExcerptLatex != "" {
			excParts = append(excParts, *p.WrongExcerptLatex)
		}
		if firstErrTag == nil && p.ErrorTag != nil {
			firstErrTag = p.ErrorTag
		}
	}
	for _, p := range located {
		for _, reg := range parseAnswerRegions(p.AnswerRegions) {
			rk := fmt.Sprintf("%d:%v:%s", reg.Page, reg.BBox, reg.Kind)
			if !seenReg[rk] {
				if len(mergedRegs) >= assets.MaxAnswerRegions {
					return mergedResultData{}, errBadRequest("合并后作答区域超过 24 个，请分组合并")
				}
				seenReg[rk] = true
				mergedRegs = append(mergedRegs, reg)
			}
		}
	}
	if len(mergedSteps) > 60 {
		return mergedResultData{}, errBadRequest(fmt.Sprintf("合并后学生手写步骤总数（%d）超过上限 60 条，请先精简后再合并", len(mergedSteps)))
	}
	stepChars := 0
	for _, st := range mergedSteps {
		stepChars += len([]rune(st))
	}
	if stepChars > studentStepsMaxTotalChars {
		return mergedResultData{}, errBadRequest(fmt.Sprintf("合并后学生手写步骤总字数（%d）超过上限 %d 字，请先精简后再合并", stepChars, studentStepsMaxTotalChars))
	}
	if len(mergedStepScores) > 30 {
		return mergedResultData{}, errBadRequest(fmt.Sprintf("合并后过程分采分点总数（%d）超过上限 30 条，请先精简后再合并", len(mergedStepScores)))
	}

	rawStepIDs := make([]string, len(mergedStepScores))
	for i, st := range mergedStepScores {
		rawStepIDs[i] = st.StepID
	}
	allocIDs := allocateUniqueIDs(rawStepIDs, "r-")
	var mergedStepSum float64
	for i := range mergedStepScores {
		mergedStepScores[i].StepID = allocIDs[i]
		mergedStepSum += mergedStepScores[i].Score
	}
	mergedStepSum = round2(mergedStepSum)

	maxScore := maxScoreSum
	if reqMaxScore != nil {
		maxScore = *reqMaxScore
	}
	var scorePtr *float64
	if allHaveScore {
		sc := math.Min(maxScore, scoreAcc)
		scorePtr = &sc
	}
	verdict := "review"
	if scorePtr != nil && maxScore == 0 {
		parts := make([]grader.GradedPartResult, 0, len(picked))
		for _, row := range picked {
			if !settledResult(row) {
				scorePtr = nil
				break
			}
			parts = append(parts, grader.GradedPartResult{Verdict: row.Verdict})
		}
		if scorePtr != nil {
			verdict = grader.AggregatePartVerdict(parts, 0, 0)
		}
	} else if scorePtr != nil {
		if *scorePtr == maxScore {
			verdict = "correct"
		} else if *scorePtr == 0 {
			verdict = "wrong"
		} else {
			verdict = "partial"
		}
	}
	status := "ok"
	if verdict == "review" {
		status = "needs_review"
	}
	stepOverridden := len(mergedStepScores) > 0 &&
		(anyStepOverridden || anyMissingSteps || scorePtr == nil || math.Abs(*scorePtr-mergedStepSum) > 0.01)

	if mergedRegs == nil {
		mergedRegs = []AnswerRegion{}
	}
	if mergedSteps == nil {
		mergedSteps = []string{}
	}
	if mergedStepScores == nil {
		mergedStepScores = []StepScoreItem{}
	}
	errTag := firstErrTag
	if verdict == "correct" {
		errTag = nil
	}
	return mergedResultData{
		page:           mergedPage,
		pages:          mergedPages,
		anchorY:        mergedAnchorY,
		regs:           mergedRegs,
		steps:          mergedSteps,
		stepScores:     mergedStepScores,
		stepOverridden: stepOverridden,
		maxScore:       maxScore,
		score:          scorePtr,
		verdict:        verdict,
		status:         status,
		ansLatex:       strings.Join(ansParts, "\n"),
		comment:        strings.Join(cmtParts, "；"),
		wrongExcerpt:   optStrPtr(strings.Join(excParts, "\n")),
		errorTag:       errTag,
		retiredSlices:  retiredSlices,
	}, nil
}
