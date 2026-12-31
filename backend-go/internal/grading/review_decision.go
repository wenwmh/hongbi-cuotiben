package grading

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type reviewPatchRequest struct {
	resultPatchReq
	ReviewSource *string `json:"reviewSource"`
	ReviewPage   *int    `json:"reviewPage"`
}

// Derive the audit action from the locked result, never from a student-facing comment.
func (req reviewPatchRequest) reviewAction(live sqlcgen.QuestionResult, audit recheckAuditState, pageCount int) (string, error) {
	if req.ReviewSource == nil && req.ReviewPage == nil {
		return "patch", nil
	}
	if derefStr(req.ReviewSource) != "paper_override" || req.ReviewPage == nil || req.Score == nil ||
		req.ExpectedUpdatedAt == nil || req.Pages != nil {
		return "", errBadRequest("纸质原卷手判需提交页码、手填分数和当前版本")
	}
	page := *req.ReviewPage
	v := toQuestionResultView(live)
	v.applyAudit(audit)
	if v.ReviewState != "pending" || isUnlocatedMissedResult(live, v.ReviewProjection) {
		return "", errConflict("当前复核状态不允许纸质原卷手判")
	}
	if page < 1 || page > pageCount || page > 200 {
		return "", errBadRequest("纸质原卷页码超出范围")
	}
	if v.Page != page && !slices.Contains(v.Pages, page) && !slices.ContainsFunc(v.AnswerRegions, func(reg AnswerRegion) bool {
		return reg.Page == page
	}) {
		return "", errBadRequest("请核对当前题所在的原卷页码")
	}
	return "paper_override:" + strconv.Itoa(page), nil
}

func recordDecision(ctx context.Context, tx pgx.Tx, row sqlcgen.QuestionResult, actor, action string, token *string) error {
	_, err := tx.Exec(ctx, `INSERT INTO result_review_events(result_id,version,actor_id,action,verdict,score,undo_token)
 VALUES($1,$2,$3,$4,$5,$6,$7)`, row.ID, row.UpdatedAt, actor, action, row.Verdict, row.Score, token)
	return err
}

func (req resolveRecheckReq) applyReview(
	ctx context.Context, qtx *sqlcgen.Queries, liveBatch sqlcgen.Batch,
	live sqlcgen.QuestionResult, slot *sourceQuestionInfo, rc QuestionRecheck,
	audit recheckAuditState, choice string, ts time.Time, hasErrorTag bool, errorTagVal *string,
) (sqlcgen.QuestionResult, recheckAuditState, error) {
	nextRow := live
	nextRow.UpdatedAt = ts
	if req.Action != "" {
		nextRow.Status = "needs_review"
		state := map[string]string{"defer": "deferred", "request-retake": "retake_requested"}[req.Action]
		if state == "" {
			audit.Hold = nil
		} else {
			audit.Hold = &state
		}
		return nextRow, audit, nil
	}
	if choice == "candidate" && slot == nil && (live.PaperItemID != nil || live.PaperQuestionID != nil) {
		return live, audit, errConflict("题版已变更，请重新核对")
	}
	tsStr := formatTime(ts)
	liveParts := parsePartResults(live.PartResults)
	var stdParts []grader.StandardPartItem
	if slot != nil {
		stdParts = parseStandardParts(slot.Parts)
	}
	var evidence grader.ReviewEvidence
	_ = json.Unmarshal(audit.Evidence, &evidence)
	if choice == "candidate" {
		view := toQuestionResultView(live)
		view.applyAudit(audit)
		for _, c := range view.ReviewCandidates {
			if c.Key != req.CandidateKey {
				continue
			}
			if slot == nil && len(liveParts) == 0 && len(rc.PartResults) > 0 {
				liveParts = rc.PartResults
			}
			parts, err := validateCompositePartAdoption(c.Outcome, c.EarnedScore, live.MaxScore, c.PartScores, liveParts, stdParts)
			if err != nil {
				return live, audit, err
			}
			if len(parts) > 0 {
				nextRow.PartResults = mustJSON(parts)
			}
			if len(c.StepScores) > 0 {
				steps := make([]StepScoreItem, len(c.StepScores))
				for i, step := range c.StepScores {
					steps[i] = StepScoreItem(step)
				}
				if !isRecheckRubricCompatibleTx(ctx, qtx, liveBatch, live, slot, QuestionRecheck{StepScores: steps, Score: c.EarnedScore}) {
					return live, audit, errConflict("采分标准已变更，请重新核对")
				}
				nextRow.StepScores = mustJSON(steps)
				nextRow.StepScoresOverridden = false
			} else if len(parseStepScores(live.StepScores)) > 0 {
				nextRow.StepScoresOverridden = true
			}
			nextRow.Score, nextRow.Verdict = c.EarnedScore, c.Outcome
			if c.Reading != "" {
				adoptReading(&nextRow, c.Reading)
			}
			nextRow.Status, nextRow.TeacherOverridden = "ok", true
			if c.Key == "primary" {
				nextRow.Comment = grader.CleanReviewRequestTail(nextRow.Comment)
			} else {
				nextRow.ErrorTag = nil
				nextRow.WrongExcerptLatex = nil
				if c.Key == "alternate" {
					nextRow.ErrorTag = rc.ErrorTag
					if strings.TrimSpace(rc.Comment) != "" {
						nextRow.Comment = grader.CleanReviewRequestTail(rc.Comment)
					}
				} else {
					nextRow.Comment = grader.CleanReviewRequestTail(c.Rationale)
				}
			}
			if c.Outcome == "correct" {
				nextRow.ErrorTag = nil
				nextRow.WrongExcerptLatex = nil
			}
			if rc.Status == "pending" {
				switch c.Key {
				case "primary", "alternate":
					rc.Status = "adopted_primary"
					if c.Key == "alternate" {
						rc.Status = "adopted_recheck"
					}
					rc.ResolvedAt = &tsStr
					nextRow.Recheck = mustJSON(rc)
				default:
					nextRow.Recheck = nil
				}
			}
			return nextRow, audit.withDecision(live.Recheck, c.Key), nil
		}
		return live, audit, errConflict("该候选已失效，请刷新核对")
	}
	switch choice {
	case "primary":
		if evidence.Primary != "" {
			adoptReading(&nextRow, evidence.Primary)
		}
		if live.Score == nil || live.Verdict == "review" {
			return live, audit, errBadRequest("主审尚未给出有效得分与明确判定，无法直接采纳主审，请手动输入得分或采纳复核")
		}
		if inv := grader.ValidateScoreVerdictInvariant(live.Verdict, live.Score, live.MaxScore); inv != nil {
			return live, audit, errConflict("主审判定与分值矛盾，无法直接采纳：" + inv.Message)
		}
		normParts, pErr := validateCompositePartAdoption(live.Verdict, live.Score, live.MaxScore, liveParts, liveParts, stdParts)
		if pErr != nil {
			return live, audit, pErr
		}
		if len(normParts) > 0 {
			nextRow.PartResults = mustJSON(normParts)
		}
		rc.Status = "adopted_primary"
		rc.ResolvedAt = &tsStr
		nextRow.Status = "ok"
		nextRow.TeacherOverridden = true
		nextRow.Recheck = mustJSON(rc)
	case "custom":
		if *req.Score > live.MaxScore {
			return live, audit, errBadRequest("得分不得大于满分")
		}
		sc := *req.Score
		v := "partial"
		if req.Verdict != nil {
			v = *req.Verdict
		} else if live.MaxScore == 0 {
			expected := len(stdParts)
			if expected == 0 {
				expected = len(liveParts)
			}
			if req.PartResults == nil || len(*req.PartResults) != expected {
				return live, audit, errBadRequest("请先选择本题的掌握情况")
			}
			if _, complete := compositePartScoreSum(*req.PartResults); !complete {
				return live, audit, errBadRequest("请先选择本题的掌握情况")
			}
			v = grader.AggregatePartVerdict(*req.PartResults, 0, 0)
		} else if sc == live.MaxScore {
			v = "correct"
		} else if sc == 0 {
			v = "wrong"
		}
		if inv := grader.ValidateScoreVerdictInvariant(v, &sc, live.MaxScore); inv != nil {
			return live, audit, errBadRequest("判定与分值矛盾：" + inv.Message)
		}
		candParts := liveParts
		if req.PartResults != nil {
			candParts = *req.PartResults
		}
		normParts, pErr := validateCompositePartAdoption(v, &sc, live.MaxScore, candParts, liveParts, stdParts)
		if pErr != nil {
			return live, audit, pErr
		}
		if len(normParts) > 0 {
			nextRow.PartResults = mustJSON(normParts)
		}
		rc.Status = "adopted_primary"
		rc.ResolvedAt = &tsStr
		nextRow.Score = &sc
		nextRow.Verdict = v
		nextRow.Status = "ok"
		nextRow.TeacherOverridden = true
		if len(parseStepScores(live.StepScores)) > 0 {
			nextRow.StepScoresOverridden = true
		}
		if req.Comment != nil {
			nextRow.Comment = *req.Comment
		}
		if v == "correct" {
			nextRow.ErrorTag = nil
			nextRow.WrongExcerptLatex = nil
		} else if hasErrorTag {
			nextRow.ErrorTag = errorTagVal
		}
		nextRow.Recheck = mustJSON(rc)
	case "recheck":
		if evidence.Reading != "" {
			adoptReading(&nextRow, evidence.Reading)
		}
		if math.Round(rc.MaxScore*100) != math.Round(live.MaxScore*100) {
			return live, audit, errConflict("本题满分已变更，旧复核建议已失效，请重新批改或手动核对")
		}
		if inv := grader.ValidateScoreVerdictInvariant(rc.Verdict, rc.Score, live.MaxScore); inv != nil {
			return live, audit, errConflict("复核结果判定与分值矛盾，请直接手动核对打分")
		}
		if rc.Score != nil {
			sc := *rc.Score
			rcParts := rc.PartResults
			if len(stdParts) == 0 && len(liveParts) == 0 {
				rcParts = nil
			}
			normParts, pErr := validateCompositePartAdoption(rc.Verdict, rc.Score, live.MaxScore, rcParts, liveParts, stdParts)
			if pErr != nil {
				return live, audit, pErr
			}
			if len(normParts) > 0 {
				nextRow.PartResults = mustJSON(normParts)
			}
			adoptSteps := isRecheckRubricCompatibleTx(ctx, qtx, liveBatch, live, slot, rc)
			rc.Status = "adopted_recheck"
			rc.ResolvedAt = &tsStr
			nextRow.Score = &sc
			nextRow.Verdict = rc.Verdict
			nextRow.Status = "ok"
			nextRow.TeacherOverridden = true
			if adoptSteps {
				nextRow.StepScores = mustJSON(rc.StepScores)
				nextRow.StepScoresOverridden = false
			} else {
				nextRow.StepScoresOverridden = len(parseStepScores(live.StepScores)) > 0 || len(rc.StepScores) > 0
			}
			if rc.Verdict == "correct" {
				nextRow.ErrorTag = nil
				nextRow.WrongExcerptLatex = nil
			} else {
				nextRow.ErrorTag = rc.ErrorTag
			}
			if strings.TrimSpace(rc.Comment) != "" {
				nextRow.Comment = rc.Comment
			}
			nextRow.Recheck = mustJSON(rc)
		} else {
			rc.Status = "adopted_recheck"
			rc.ResolvedAt = &tsStr
			nextRow.Score = nil
			nextRow.Verdict = "review"
			nextRow.Status = "needs_review"
			nextRow.TeacherOverridden = false
			nextRow.StepScoresOverridden = len(parseStepScores(live.StepScores)) > 0
			nextRow.ErrorTag = rc.ErrorTag
			if strings.TrimSpace(rc.Comment) != "" {
				nextRow.Comment = rc.Comment
			}
			nextRow.Recheck = mustJSON(rc)
		}
	}

	return nextRow, audit.withDecision(live.Recheck, choice), nil
}

func (audit recheckAuditState) withDecision(raw []byte, source string) recheckAuditState {
	var evidence grader.ReviewEvidence
	_ = json.Unmarshal(audit.Evidence, &evidence)
	if evidence.Execution == nil && !isNullJSON(raw) {
		evidence.Execution = raw
	}
	evidence.DecisionSource = source
	audit.Evidence = mustJSON(evidence)
	audit.Hold = nil
	return audit
}

func adoptReading(row *sqlcgen.QuestionResult, reading string) {
	if row.StudentAnswerLatex == reading || strings.TrimSpace(reading) == "" {
		return
	}
	if strings.TrimSpace(row.StudentAnswerLatex) != "" && !grader.IsAdoptableAnswerReading(reading) {
		return
	}
	row.StudentAnswerLatex = reading
	row.WrongExcerptLatex = nil
	if row.SelectedOption != nil {
		row.SelectedOption = grader.NormalizeSelectedOption(&reading)
	}
}
