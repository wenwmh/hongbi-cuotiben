package grading

import (
	"encoding/json"
	"math"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
	"golang.org/x/text/unicode/norm"
)

type stepScoreUpdateReq struct {
	StepID *string `json:"stepId"`
	Step   *string `json:"step"`
	Score  float64 `json:"score"`
}

type resultPatchReq struct {
	QuestionNo        *string                    `json:"questionNo"`
	PartStepUpdate    *partStepUpdate            `json:"partStepUpdate"`
	Score             *float64                   `json:"score"`
	Verdict           *string                    `json:"verdict"`
	Comment           *string                    `json:"comment"`
	Status            *string                    `json:"status"`
	StepScores        *[]StepScoreItem           `json:"stepScores"`
	StepScoreUpdate   *stepScoreUpdateReq        `json:"stepScoreUpdate"`
	PartResults       *[]grader.GradedPartResult `json:"partResults"`
	ExpectedUpdatedAt *string                    `json:"expectedUpdatedAt"`
	ErrorTag          json.RawMessage            `json:"errorTag"`
	Pages             *[]int                     `json:"pages"`
	StudentSteps      *[]string                  `json:"studentSteps"`
}

func normStepName(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(norm.NFKC.String(s)), ""))
}

func validateResultPatchReq(req *resultPatchReq) (hasErrorTag bool, errorTagVal *string, err error) {
	if len(req.ErrorTag) > 0 {
		hasErrorTag = true
		t := strings.TrimSpace(string(req.ErrorTag))
		if t != "null" {
			var sv string
			if uErr := json.Unmarshal(req.ErrorTag, &sv); uErr != nil || !allowedErrorTags[sv] {
				return false, nil, errBadRequest("数据校验失败")
			}
			errorTagVal = &sv
		}
	}
	if req.StepScores != nil && req.StepScoreUpdate != nil {
		return false, nil, errBadRequest("不可同时提交整组与单步步骤分")
	}
	if req.PartStepUpdate != nil {
		u := req.PartStepUpdate
		if req.ExpectedUpdatedAt == nil || req.PartResults != nil || req.Score != nil || req.StepScores != nil || req.StepScoreUpdate != nil || req.Verdict != nil || req.Status != nil ||
			u.Score == nil || !isValidScore(*u.Score) || math.Trunc(*u.Score*2) != *u.Score*2 || u.StepID == "" || (u.PartID == "" && u.PartNo == "") {
			return false, nil, errBadRequest("请选择小问和采分点，按 0.5 分提交并携带当前版本")
		}
	}
	hasMut := req.QuestionNo != nil || req.PartStepUpdate != nil || req.Score != nil || req.Verdict != nil || req.Comment != nil || req.Status != nil ||
		req.StepScores != nil || req.StepScoreUpdate != nil || req.PartResults != nil || hasErrorTag || req.Pages != nil || req.StudentSteps != nil
	if !hasMut {
		return false, nil, errBadRequest("请提供至少一项需要修改的字段")
	}
	if req.QuestionNo != nil {
		tr := strings.TrimSpace(*req.QuestionNo)
		if tr == "" || len([]rune(tr)) > 64 || !noNul(tr) || qno.IsPlaceholderQuestionNo(tr) {
			return false, nil, errBadRequest("请填写具体有效的题号")
		}
		*req.QuestionNo = tr
	}
	if req.Score != nil && !isValidScore(*req.Score) {
		return false, nil, errBadRequest("数据校验失败")
	}
	if req.Verdict != nil && !allowedVerdicts[*req.Verdict] {
		return false, nil, errBadRequest("数据校验失败")
	}
	if req.Status != nil && *req.Status != "ok" && *req.Status != "needs_review" {
		return false, nil, errBadRequest("数据校验失败")
	}
	if req.Comment != nil && (!noNul(*req.Comment) || len([]rune(*req.Comment)) > 100000) {
		return false, nil, errBadRequest("数据校验失败")
	}
	if req.StepScores != nil {
		if len(*req.StepScores) > 30 {
			return false, nil, errBadRequest("数据校验失败")
		}
		seenStepIDs := make(map[string]bool, len(*req.StepScores))
		for i, st := range *req.StepScores {
			st.Step = strings.TrimSpace(st.Step)
			if st.StepID != "" {
				if !validIDRe.MatchString(st.StepID) || seenStepIDs[st.StepID] {
					return false, nil, errBadRequest("数据校验失败")
				}
				seenStepIDs[st.StepID] = true
			}
			if st.Step == "" || len([]rune(st.Step)) > 400 || !noNul(st.Step) ||
				!noNul(st.Note) || len([]rune(st.Note)) > 1000 ||
				!isValidScore(st.Score) || !isValidScore(st.MaxScore) || st.Score > st.MaxScore {
				return false, nil, errBadRequest("数据校验失败")
			}
			(*req.StepScores)[i] = st
		}
	}
	if req.StepScoreUpdate != nil {
		u := req.StepScoreUpdate
		if !isValidScore(u.Score) {
			return false, nil, errBadRequest("数据校验失败")
		}
		hasID := u.StepID != nil && strings.TrimSpace(*u.StepID) != ""
		hasStep := u.Step != nil && strings.TrimSpace(*u.Step) != ""
		if !hasID && !hasStep {
			return false, nil, errBadRequest("必须提供 stepId 或步骤名称")
		}
		if hasID && !validIDRe.MatchString(*u.StepID) {
			return false, nil, errBadRequest("数据校验失败")
		}
		if hasStep && (!noNul(*u.Step) || len([]rune(strings.TrimSpace(*u.Step))) > 400) {
			return false, nil, errBadRequest("数据校验失败")
		}
	}
	if req.StudentSteps != nil {
		if len(*req.StudentSteps) > 60 {
			return false, nil, errBadRequest("数据校验失败")
		}
		total := 0
		for _, s := range *req.StudentSteps {
			rc := len([]rune(s))
			if !noNul(s) || rc > 4000 {
				return false, nil, errBadRequest("数据校验失败")
			}
			total += rc
		}
		if total > studentStepsMaxTotalChars {
			return false, nil, errBadRequest("数据校验失败")
		}
	}
	if req.PartResults != nil {
		if err := validatePatchPartResultsReq(*req.PartResults); err != nil {
			return false, nil, err
		}
	}
	return hasErrorTag, errorTagVal, nil
}

type computedPatchGrade struct {
	nextSteps       []StepScoreItem
	nextPartResults []byte
	nextScore       *float64
	stepOverridden  bool
	nextVerdict     string
	nextStatus      string
	nextErrTag      *string
	nextRecheck     []byte
}

func computePatchedGrade(live sqlcgen.QuestionResult, req *resultPatchReq, hasErrorTag bool, errorTagVal *string, stdParts []grader.StandardPartItem) (computedPatchGrade, error) {
	if req.PartStepUpdate != nil {
		parts, err := req.PartStepUpdate.apply(parsePartResults(live.PartResults))
		if err != nil {
			return computedPatchGrade{}, err
		}
		cp := *req
		cp.PartResults = &parts
		req = &cp
	}
	liveSteps := parseStepScores(live.StepScores)
	nextSteps := liveSteps
	if req.StepScores != nil {
		nextSteps = *req.StepScores
	} else if req.StepScoreUpdate != nil {
		upd := req.StepScoreUpdate
		targetIdx := -1
		if upd.StepID != nil && strings.TrimSpace(*upd.StepID) != "" {
			for i, st := range liveSteps {
				if st.StepID == *upd.StepID {
					targetIdx = i
					break
				}
			}
			if targetIdx < 0 {
				return computedPatchGrade{}, errConflict("目标采分点已变更或不存在，请刷新后再试")
			}
		} else {
			wanted := normStepName(*upd.Step)
			var matches []int
			for i, st := range liveSteps {
				if normStepName(st.Step) == wanted {
					matches = append(matches, i)
				}
			}
			if len(matches) == 0 {
				return computedPatchGrade{}, errConflict("目标采分点已变更或不存在，请刷新后再试")
			}
			if len(matches) > 1 {
				return computedPatchGrade{}, errConflict("存在同名采分点，请刷新后重试")
			}
			targetIdx = matches[0]
		}
		if upd.Score > liveSteps[targetIdx].MaxScore {
			return computedPatchGrade{}, errBadRequest("步骤得分不得大于步骤满分")
		}
		nextSteps = append([]StepScoreItem(nil), liveSteps...)
		nextSteps[targetIdx].Score = upd.Score
	}
	var stepSum float64
	for _, st := range nextSteps {
		stepSum += st.Score
	}
	stepSum = round2(stepSum)

	hasStep := req.StepScores != nil || req.StepScoreUpdate != nil
	hasScore := req.Score != nil
	var nextScore *float64
	var stepOverridden bool
	switch {
	case hasStep && !hasScore:
		if len(nextSteps) > 0 {
			if stepSum > live.MaxScore {
				return computedPatchGrade{}, errBadRequest("步骤得分合计不得大于本题满分")
			}
			sc := stepSum
			nextScore = &sc
		} else if req.Verdict != nil && *req.Verdict == "correct" {
			sc := live.MaxScore
			nextScore = &sc
		} else if req.Verdict != nil && (*req.Verdict == "blank" || *req.Verdict == "wrong") {
			sc := 0.0
			nextScore = &sc
		} else {
			nextScore = live.Score
		}
		stepOverridden = false
	case hasScore && !hasStep:
		if *req.Score > live.MaxScore {
			return computedPatchGrade{}, errBadRequest("得分不得大于满分")
		}
		sc := *req.Score
		nextScore = &sc
		stepOverridden = len(liveSteps) > 0
	case hasScore && hasStep:
		if *req.Score > live.MaxScore {
			return computedPatchGrade{}, errBadRequest("得分不得大于满分")
		}
		sc := *req.Score
		nextScore = &sc
		stepOverridden = len(nextSteps) > 0 && math.Abs(sc-stepSum) > 0.01
	default:
		if req.Verdict != nil && *req.Verdict == "correct" {
			sc := live.MaxScore
			nextScore = &sc
		} else if req.Verdict != nil && (*req.Verdict == "blank" || *req.Verdict == "wrong") {
			sc := 0.0
			nextScore = &sc
		} else {
			nextScore = live.Score
		}
		if nextScore != nil && *nextScore > live.MaxScore {
			return computedPatchGrade{}, errBadRequest("得分不得大于满分")
		}
		scoreDiffer := (nextScore == nil) != (live.Score == nil) || (nextScore != nil && live.Score != nil && *nextScore != *live.Score)
		if scoreDiffer && len(liveSteps) > 0 {
			stepOverridden = nextScore == nil || math.Abs(*nextScore-stepSum) > 0.01
		} else {
			stepOverridden = live.StepScoresOverridden
		}
	}

	scoreChangedByInput := hasScore || (hasStep && len(nextSteps) > 0)
	if live.MaxScore == 0 {
		// A zero carries no mastery decision. Preserve an existing verdict or
		// require the teacher to choose one when resolving a pending result.
		if req.Verdict != nil && *req.Verdict == "partial" && nextScore == nil {
			nextScore = new(float64)
		}
		if scoreChangedByInput && req.Verdict == nil && req.PartResults == nil && !settledResult(live) {
			return computedPatchGrade{}, errBadRequest("请先选择本题的掌握情况")
		}
		scoreChangedByInput = false
	}
	nextVerdict := live.Verdict
	if req.Verdict != nil {
		nextVerdict = *req.Verdict
	} else if scoreChangedByInput {
		if nextScore == nil {
			nextVerdict = "review"
		} else if *nextScore == live.MaxScore {
			nextVerdict = "correct"
		} else if *nextScore == 0 {
			nextVerdict = "wrong"
		} else {
			nextVerdict = "partial"
		}
	}
	nextStatus := live.Status
	if req.Status != nil {
		nextStatus = *req.Status
	} else if scoreChangedByInput || req.Verdict != nil {
		if nextVerdict == "review" {
			nextStatus = "needs_review"
		} else {
			nextStatus = "ok"
		}
	}
	if req.Verdict != nil && *req.Verdict == "review" && req.Score == nil && !hasStep {
		nextScore = nil
	}
	if req.PartResults != nil && len(nextSteps) > 0 && !hasStep {
		stepOverridden = true
	}
	nextPartsRaw := live.PartResults
	liveParts := parsePartResults(live.PartResults)
	isComposite := len(liveParts) > 0 || len(stdParts) > 0
	if req.PartResults != nil {
		if !isComposite {
			if len(*req.PartResults) > 0 {
				return computedPatchGrade{}, errBadRequest("非复合题不可提交小问明细（partResults）")
			}
		} else if len(*req.PartResults) == 0 {
			return computedPatchGrade{}, errConflict("复合题不可清空小问明细（partResults）")
		} else if partSum, allPartScored := compositePartScoreSum(*req.PartResults); allPartScored {
			if !hasScore {
				sc := partSum
				nextScore = &sc
				if req.Verdict == nil && live.MaxScore > 0 {
					if sc == live.MaxScore {
						nextVerdict = "correct"
					} else if sc == 0 {
						nextVerdict = "wrong"
					} else {
						nextVerdict = "partial"
					}
				}
				if req.Status == nil {
					nextStatus = "ok"
				}
			}
			if live.MaxScore == 0 && req.Verdict == nil {
				nextVerdict = grader.AggregatePartVerdict(*req.PartResults, 0, 0)
				if req.Status == nil {
					nextStatus = "ok"
				}
			}
			normParts, pErr := validateCompositePartAdoption(nextVerdict, nextScore, live.MaxScore, *req.PartResults, liveParts, stdParts)
			if pErr != nil {
				return computedPatchGrade{}, pErr
			}
			nextPartsRaw = mustJSON(normParts)
		} else {
			if req.Status != nil && *req.Status == "ok" {
				return computedPatchGrade{}, errConflict("复合题存在待核小问时不可将母题确认为 ok")
			}
			normParts, pErr := validateCompositeIncompleteParts(*req.PartResults, liveParts, stdParts)
			if pErr != nil {
				return computedPatchGrade{}, pErr
			}
			// Any child part unscored/review forces parent into review/needs_review (#102).
			nextScore = nil
			nextVerdict = "review"
			nextStatus = "needs_review"
			nextPartsRaw = mustJSON(normParts)
		}
	} else if isComposite && (hasScore || hasStep || req.Verdict != nil || nextStatus == "ok") && nextVerdict != "review" {
		if _, pErr := validateCompositePartAdoption(nextVerdict, nextScore, live.MaxScore, liveParts, liveParts, stdParts); pErr != nil {
			return computedPatchGrade{}, pErr
		}
	}
	if nextStatus == "ok" && (nextScore == nil || nextVerdict == "review") {
		return computedPatchGrade{}, errBadRequest("请先给出有效得分与明确判定后再确认")
	}
	if inv := grader.ValidateScoreVerdictInvariant(nextVerdict, nextScore, live.MaxScore); inv != nil {
		return computedPatchGrade{}, errBadRequest("判定与分值矛盾：" + inv.Message)
	}

	nextErrTag := live.ErrorTag
	if nextVerdict == "correct" {
		nextErrTag = nil
	} else if hasErrorTag {
		nextErrTag = errorTagVal
	}

	nextRecheck := live.Recheck
	if !isNullJSON(live.Recheck) {
		var rc QuestionRecheck
		if json.Unmarshal(live.Recheck, &rc) == nil {
			gradeMut := hasScore || hasStep || req.PartResults != nil || req.Verdict != nil || req.Status != nil
			outcomeDiv := (nextScore == nil) != (live.Score == nil) ||
				(nextScore != nil && live.Score != nil && *nextScore != *live.Score) ||
				nextVerdict != live.Verdict
			if (rc.Status == "pending" && gradeMut) || (rc.Status != "pending" && outcomeDiv) {
				nextRecheck = nil
			}
		}
	}

	return computedPatchGrade{
		nextSteps:       nextSteps,
		nextPartResults: nextPartsRaw,
		nextScore:       nextScore,
		stepOverridden:  stepOverridden,
		nextVerdict:     nextVerdict,
		nextStatus:      nextStatus,
		nextErrTag:      nextErrTag,
		nextRecheck:     nextRecheck,
	}, nil
}
