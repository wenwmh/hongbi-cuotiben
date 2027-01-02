package exports

import (
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

func isUnverifiedAIExportQuestion(poolStatus, answerSource string) bool {
	return domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{PoolStatus: poolStatus, AnswerSource: answerSource})
}

func hasUnresolvedExportAnalysisTextWarning(analysis string) bool {
	return domainpolicy.HasUnresolvedWarning(analysis, nil)
}

func hasUnresolvedExportPartsWarning(parts []QuestionPart) bool {
	for _, p := range parts {
		if domainpolicy.HasUnresolvedWarning(p.AnalysisLatex, nil) || domainpolicy.HasUnresolvedWarning(p.AnswerLatex, nil) {
			return true
		}
	}
	return false
}

func isUnverifiedExportPaperSlot(pq *sqlcgen.ListPaperQuestionsByIDsRow) bool {
	return pq != nil && domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus: pq.PoolStatus, AnswerSource: pq.AnswerSource, HasAnswerConflict: pq.HasAnswerConflict,
		MathWitnessStatus: pq.MathWitnessStatus, IsPlaceholderStem: pq.IsPlaceholderStem, AnalysisLatex: pq.AnalysisLatex, PartsJSON: pq.Parts,
	})
}

func isUnverifiedExportPoolQuestion(q *sqlcgen.ListQuestionsByIDsRow) bool {
	return q != nil && domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus: q.PoolStatus, AnswerSource: q.AnswerSource, HasAnswerConflict: q.HasAnswerConflict,
		MathWitnessStatus: q.MathWitnessStatus, IsPlaceholderStem: q.IsPlaceholderStem, AnalysisLatex: q.AnalysisLatex, PartsJSON: q.Parts,
	})
}

func isPendingRecheckExport(raw []byte) bool {
	if len(raw) < 2 {
		return false
	}
	var rc struct {
		Status string `json:"status"`
	}
	return json.Unmarshal(raw, &rc) == nil && rc.Status == "pending"
}

func isWrongExportVerdict(v string) bool {
	return v == "wrong" || v == "partial" || v == "blank"
}

func isSettledExportResult(status, verdict, questionNo string, score *float64, reviewHold *string, recheck []byte) bool {
	if status != "ok" || score == nil || verdict == "review" || reviewHold != nil || isPendingRecheckExport(recheck) || qno.IsPlaceholderQuestionNo(questionNo) {
		return false
	}
	return verdict == "correct" || isWrongExportVerdict(verdict)
}

func isConfirmedWrongExportResult(status, verdict, questionNo string, score *float64, maxScore float64, reviewHold *string, recheck []byte) bool {
	if !isSettledExportResult(status, verdict, questionNo, score, reviewHold, recheck) || !isWrongExportVerdict(verdict) {
		return false
	}
	return *score < maxScore || (maxScore == 0 && *score == 0)
}

func checkOwner(actor Actor, ownerID string) error {
	if actor.Role == "admin" || actor.ID == ownerID {
		return nil
	}
	return errForbidden("没有权限")
}

func sanitizePartsAnswers(parts []QuestionPart, includeAnswers, includeAnalysis bool) []QuestionPart {
	if includeAnswers && includeAnalysis {
		return parts
	}
	out := make([]QuestionPart, len(parts))
	for i, p := range parts {
		if !includeAnswers {
			p.AnswerLatex = ""
			p.AnalysisLatex = ""
			p.Rubric = []RubricItem{}
		} else if !includeAnalysis {
			p.AnalysisLatex = ""
		}
		out[i] = p
	}
	return out
}

// stripAllQuestionRasterAndUnreleasedMedia recursively clears all raster figureImageKey
// references across stem, structuredOptions, parts, and part.structuredOptions.
// When stripVectors is true, unreleased SVG/TikZ media is also stripped.
func stripAllQuestionRasterAndUnreleasedMedia(eq *ExportQuestion, stripVectors bool) {
	if eq == nil {
		return
	}
	eq.FigureImageKey = ""
	if stripVectors {
		eq.FigureSVG = ""
		eq.FigureTikZ = ""
	}
	for i := range eq.StructuredOptions {
		eq.StructuredOptions[i].FigureImageKey = nil
		if stripVectors {
			eq.StructuredOptions[i].FigureSVG = nil
			eq.StructuredOptions[i].FigureTikZ = nil
		}
	}
	for i := range eq.Parts {
		eq.Parts[i].FigureImageKey = nil
		if stripVectors {
			eq.Parts[i].FigureSVG = nil
			eq.Parts[i].FigureTikZ = nil
		}
		for j := range eq.Parts[i].StructuredOptions {
			eq.Parts[i].StructuredOptions[j].FigureImageKey = nil
			if stripVectors {
				eq.Parts[i].StructuredOptions[j].FigureSVG = nil
				eq.Parts[i].StructuredOptions[j].FigureTikZ = nil
			}
		}
	}
}

func matchingPaperSlot(questionID string, slot *sqlcgen.ListPaperQuestionsByIDsRow) *sqlcgen.ListPaperQuestionsByIDsRow {
	if slot == nil {
		return nil
	}
	if questionID != "" && slot.QuestionID != questionID {
		return nil
	}
	return slot
}

func isAutoDraftPaperRow(sourceKind string, sourceFiles []byte) bool {
	if sourceKind != "draft" {
		return false
	}
	files := DecodeJSON[[]any](sourceFiles)
	return len(files) == 0
}

type historicalMistakeLink struct {
	QuestionResultID string
	QuestionID       string
}

type historicalIDState struct {
	QuestionID string
	Conflict   bool
}

// buildHistoricalResultIDMap ports apps/worker/src/question-history.ts withHistoricalIds:
// looks up direct question_result_id -> question_id links from mistakes; if multiple
// mistakes disagree on question_id for the same result, marks Conflict = true so callers
// clear paper slot bindings instead of guessing.
func buildHistoricalResultIDMap(links []historicalMistakeLink) map[string]historicalIDState {
	out := make(map[string]historicalIDState)
	for _, ln := range links {
		if ln.QuestionResultID == "" || ln.QuestionID == "" {
			continue
		}
		prev, exists := out[ln.QuestionResultID]
		if !exists {
			out[ln.QuestionResultID] = historicalIDState{QuestionID: ln.QuestionID}
			continue
		}
		if prev.Conflict || prev.QuestionID != ln.QuestionID {
			out[ln.QuestionResultID] = historicalIDState{Conflict: true}
		}
	}
	return out
}

// cleanHistoricalMistakeFields ports apps/worker/src/question-history.ts historicalMistake:
// detects slot rebind conflicts or lost identity so stale cached mistake content is cleared.
func cleanHistoricalMistakeFields(
	mStem, mAna, mSVG, mImgKey, mFigMode, mQID, qrQID, wrongExcerpt string,
	ownedSlot *sqlcgen.ListPaperQuestionsByIDsRow,
	pool *sqlcgen.ListQuestionsByIDsRow,
) (stem, ana, svg, imgKey, figMode string, matchedSlot *sqlcgen.ListPaperQuestionsByIDsRow, conflictCleared bool) {
	id := firstNonEmpty(qrQID, mQID)
	matchedSlot = matchingPaperSlot(id, ownedSlot)
	conflict := id != "" && mQID != "" && id != mQID
	lostIdentity := mQID == "" && ownedSlot != nil && matchedSlot == nil
	if !conflict && !lostIdentity {
		return mStem, mAna, mSVG, mImgKey, mFigMode, matchedSlot, false
	}
	// Stale mistake cache conflicted with authoritative question; clear cached fields.
	if matchedSlot != nil {
		anaOut := matchedSlot.AnalysisLatex
		if isUnverifiedExportPaperSlot(matchedSlot) {
			anaOut = ""
		}
		return matchedSlot.StemLatex, anaOut,
			ptrStr(matchedSlot.FigureSvg), ptrStr(matchedSlot.FigureImageKey),
			matchedSlot.FigureMode, matchedSlot, true
	}
	if pool != nil && pool.ID == id {
		anaOut := pool.AnalysisLatex
		if isUnverifiedExportPoolQuestion(pool) {
			anaOut = ""
		}
		return pool.StemLatex, anaOut,
			ptrStr(pool.FigureSvg), ptrStr(pool.FigureImageKey),
			pool.FigureMode, nil, true
	}
	return wrongExcerpt, "", "", "", "auto", nil, true
}

func buildQuestionFromSources(
	key, no string,
	orderIdx int32,
	pq *sqlcgen.ListPaperQuestionsByIDsRow,
	pool *sqlcgen.ListQuestionsByIDsRow,
	mStem, mAna, mSVG, mImgKey, mFigMode string,
	dq *DraftStandardQuestion,
	fallbackScore float64,
	includeAnswers, includeAnalysis, mistakeFirst bool,
) ExportQuestion {
	eq := ExportQuestion{
		Key:          key,
		ID:           key,
		No:           no,
		OrderIndex:   orderIdx,
		Kind:         "written",
		MaxScore:     fallbackScore,
		OptionLayout: "auto",
		AnswerSource: "none",
		FigureKind:   "none",
		FigureMode:   "auto",
	}
	suppressAIAnalysis := false
	if pq != nil {
		eq.Kind = pq.Kind
		eq.MaxScore = pq.MaxScore
		eq.StemLatex = strings.TrimSpace(pq.StemLatex)
		eq.OptionsJSON = DecodeJSON[[]string](pq.OptionsJson)
		eq.StructuredOptions = DecodeJSON[[]StructuredOption](pq.StructuredOptions)
		eq.OptionLayout = pq.OptionLayout
		eq.Parts = DecodeJSON[[]QuestionPart](pq.Parts)
		eq.AnswerLatex = strings.TrimSpace(pq.AnswerLatex)
		if isUnverifiedExportPaperSlot(pq) {
			suppressAIAnalysis = true
		} else {
			eq.AnalysisLatex = strings.TrimSpace(pq.AnalysisLatex)
		}
		eq.AnswerSource = pq.AnswerSource
		eq.FigureKind = pq.FigureKind
		eq.HasDiagramSpec = isNonNullJSON(pq.DiagramSpec)
		eq.FigureSVG = ptrStr(pq.FigureSvg)
		eq.FigureTikZ = ptrStr(pq.FigureTikz)
		eq.FigureCaption = ptrStr(pq.FigureCaption)
		eq.FigureImageKey = ptrStr(pq.FigureImageKey)
		eq.FigureMode = pq.FigureMode
		eq.KnowledgePoints = DecodeJSON[[]string](pq.KnowledgePoints)
		eq.Rubric = DecodeJSON[[]RubricItem](pq.Rubric)
	}
	if pool != nil {
		if isUnverifiedExportPoolQuestion(pool) {
			suppressAIAnalysis = true
			eq.AnalysisLatex = ""
		}
		if pq == nil {
			eq.Kind = pool.Kind
			eq.MaxScore = pool.DefaultMaxScore
		}
		if eq.StemLatex == "" {
			eq.StemLatex = strings.TrimSpace(pool.StemLatex)
		}
		if len(eq.OptionsJSON) == 0 {
			eq.OptionsJSON = DecodeJSON[[]string](pool.OptionsJson)
		}
		if len(eq.StructuredOptions) == 0 {
			eq.StructuredOptions = DecodeJSON[[]StructuredOption](pool.StructuredOptions)
		}
		if eq.OptionLayout == "auto" && pool.OptionLayout != "auto" {
			eq.OptionLayout = pool.OptionLayout
		}
		if len(eq.Parts) == 0 {
			eq.Parts = DecodeJSON[[]QuestionPart](pool.Parts)
		}
		if eq.AnswerLatex == "" {
			eq.AnswerLatex = strings.TrimSpace(pool.AnswerLatex)
		}
		if eq.AnalysisLatex == "" && !suppressAIAnalysis {
			eq.AnalysisLatex = strings.TrimSpace(pool.AnalysisLatex)
		}
		if eq.AnswerSource == "none" {
			eq.AnswerSource = pool.AnswerSource
		}
		if eq.FigureKind == "none" {
			eq.FigureKind = pool.FigureKind
		}
		if !eq.HasDiagramSpec {
			eq.HasDiagramSpec = isNonNullJSON(pool.DiagramSpec)
		}
		if eq.FigureSVG == "" {
			eq.FigureSVG = ptrStr(pool.FigureSvg)
		}
		if eq.FigureTikZ == "" {
			eq.FigureTikZ = ptrStr(pool.FigureTikz)
		}
		if eq.FigureCaption == "" {
			eq.FigureCaption = ptrStr(pool.FigureCaption)
		}
		if eq.FigureImageKey == "" {
			eq.FigureImageKey = ptrStr(pool.FigureImageKey)
		}
		if eq.FigureMode == "auto" && pool.FigureMode != "auto" {
			eq.FigureMode = pool.FigureMode
		}
		if len(eq.KnowledgePoints) == 0 {
			eq.KnowledgePoints = DecodeJSON[[]string](pool.KnowledgePoints)
		}
		if len(eq.Rubric) == 0 {
			eq.Rubric = DecodeJSON[[]RubricItem](pool.Rubric)
		}
	}

	mImgKey = ptrStr(figurepolicy.ReusableImageKey(eq.FigureKind, &mImgKey))
	trimMStem := strings.TrimSpace(mStem)
	trimMAna := strings.TrimSpace(mAna)
	if hasUnresolvedExportAnalysisTextWarning(trimMAna) || hasUnresolvedExportPartsWarning(eq.Parts) ||
		(dq != nil && hasUnresolvedExportAnalysisTextWarning(dq.AnalysisLatex)) {
		suppressAIAnalysis = true
		eq.AnalysisLatex = ""
	}
	if suppressAIAnalysis {
		trimMAna = ""
	}
	if mistakeFirst {
		if trimMStem != "" {
			eq.StemLatex = trimMStem
		}
		if trimMAna != "" {
			eq.AnalysisLatex = trimMAna
		}
		if strings.TrimSpace(mSVG) != "" {
			eq.FigureSVG = mSVG
		}
		if strings.TrimSpace(mImgKey) != "" {
			eq.FigureImageKey = mImgKey
		}
		if mFigMode != "" && mFigMode != "auto" {
			eq.FigureMode = mFigMode
		}
	} else {
		if eq.StemLatex == "" {
			eq.StemLatex = trimMStem
		}
		if eq.AnalysisLatex == "" {
			eq.AnalysisLatex = trimMAna
		}
		if eq.FigureSVG == "" {
			eq.FigureSVG = mSVG
		}
		if eq.FigureImageKey == "" {
			eq.FigureImageKey = mImgKey
		}
		if eq.FigureMode == "auto" && mFigMode != "" && mFigMode != "auto" {
			eq.FigureMode = mFigMode
		}
	}

	if eq.StemLatex == "" && dq != nil {
		eq.StemLatex = strings.TrimSpace(dq.StemLatex)
	}
	if eq.AnswerLatex == "" && dq != nil {
		eq.AnswerLatex = strings.TrimSpace(dq.AnswerLatex)
	}
	if len(eq.Rubric) == 0 && dq != nil {
		eq.Rubric = dq.Rubric
	}

	if pq != nil {
		eq.ApplyPoolStatus(pq.PoolStatus)
	}
	if pool != nil {
		eq.ApplyPoolStatus(pool.PoolStatus)
	}
	eq.Parts = sanitizePartsAnswers(eq.Parts, includeAnswers, includeAnalysis && !suppressAIAnalysis)
	if !includeAnswers {
		eq.AnswerLatex = ""
		eq.AnalysisLatex = ""
		eq.AnswerSource = "none"
		eq.Rubric = nil
	} else if !includeAnalysis {
		eq.AnalysisLatex = ""
	}
	return eq
}

func uniqueStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}
