package grading

import (
	"context"
	"encoding/json"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type sourceQuestionInfo struct {
	ID                 string
	PaperID            string
	QuestionID         *string
	MaxScore           float64
	StemLatex          string
	AnalysisLatex      string
	SuppressAIAnalysis bool
	FigureKind         string
	FigureSvg          *string
	FigureImageKey     *string
	FigureMode         string
	KnowledgePoints    []string
	NormalizedText     string
	Rubric             []RubricItem
	Parts              []byte
}

func isUnverifiedAIQuestion(poolStatus, answerSource string) bool {
	if poolStatus != "" {
		return poolStatus != "verified" && answerSource != "official" && answerSource != "teacher"
	}
	return answerSource == "ai_generated" || answerSource == "ai_unverified"
}

func isConfirmedWrongResultTx(ctx context.Context, q *sqlcgen.Queries, res sqlcgen.QuestionResult) bool {
	if !isWrongVerdict(res.Verdict) || grader.IsPlaceholderQuestionNo(res.QuestionNo) || isPendingRecheckJSON(res.Recheck) {
		return false
	}
	if res.ID != "" && q != nil && q.DB() != nil {
		var dbStatus string
		var dbHasScore, dbHasHold bool
		err := q.DB().QueryRow(ctx,
			`SELECT status, (score IS NOT NULL), (review_hold IS NOT NULL) FROM question_results WHERE id = $1`,
			res.ID,
		).Scan(&dbStatus, &dbHasScore, &dbHasHold)
		if err == nil {
			if dbHasHold {
				return false
			}
			effStatus := res.Status
			if effStatus == "" {
				effStatus = dbStatus
			}
			hasScore := res.Score != nil || (res.Status == "" && dbHasScore)
			return effStatus == "ok" && hasScore
		}
	}
	return res.Status == "ok" && res.Score != nil
}

func fromPaperQuestionRow(pq sqlcgen.GetPaperQuestionByIDRow) *sourceQuestionInfo {
	var qidPtr *string
	if pq.QuestionID != "" {
		qc := pq.QuestionID
		qidPtr = &qc
	}
	suppress := domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus:        pq.PoolStatus,
		AnswerSource:      pq.AnswerSource,
		HasAnswerConflict: pq.HasAnswerConflict,
		MathWitnessStatus: pq.MathWitnessStatus,
		IsPlaceholderStem: pq.IsPlaceholderStem,
		AnalysisLatex:     pq.AnalysisLatex,
		PartsJSON:         pq.Parts,
	})
	ana := pq.AnalysisLatex
	if suppress {
		ana = ""
	}
	return &sourceQuestionInfo{
		ID:                 pq.ID,
		PaperID:            pq.PaperID,
		QuestionID:         qidPtr,
		MaxScore:           pq.MaxScore,
		StemLatex:          pq.StemLatex,
		AnalysisLatex:      ana,
		SuppressAIAnalysis: suppress,
		FigureKind:         pq.FigureKind,
		FigureSvg:          pq.FigureSvg,
		FigureImageKey:     figurepolicy.ReusableImageKey(pq.FigureKind, pq.FigureImageKey),
		FigureMode:         pq.FigureMode,
		KnowledgePoints:    parseStringSlice(pq.KnowledgePoints),
		NormalizedText:     pq.NormalizedText,
		Rubric:             parseRubricItems(pq.Rubric),
		Parts:              pq.Parts,
	}
}

func fromListPaperQuestionRow(pq sqlcgen.ListPaperQuestionsByPaperIDRow) *sourceQuestionInfo {
	var qidPtr *string
	if pq.QuestionID != "" {
		qc := pq.QuestionID
		qidPtr = &qc
	}
	suppress := domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus:        pq.PoolStatus,
		AnswerSource:      pq.AnswerSource,
		HasAnswerConflict: pq.HasAnswerConflict,
		MathWitnessStatus: pq.MathWitnessStatus,
		IsPlaceholderStem: pq.IsPlaceholderStem,
		AnalysisLatex:     pq.AnalysisLatex,
		PartsJSON:         pq.Parts,
	})
	ana := pq.AnalysisLatex
	if suppress {
		ana = ""
	}
	return &sourceQuestionInfo{
		ID:                 pq.ID,
		PaperID:            pq.PaperID,
		QuestionID:         qidPtr,
		MaxScore:           pq.MaxScore,
		StemLatex:          pq.StemLatex,
		AnalysisLatex:      ana,
		SuppressAIAnalysis: suppress,
		FigureKind:         pq.FigureKind,
		FigureSvg:          pq.FigureSvg,
		FigureImageKey:     figurepolicy.ReusableImageKey(pq.FigureKind, pq.FigureImageKey),
		FigureMode:         pq.FigureMode,
		KnowledgePoints:    parseStringSlice(pq.KnowledgePoints),
		NormalizedText:     pq.NormalizedText,
		Rubric:             parseRubricItems(pq.Rubric),
		Parts:              pq.Parts,
	}
}

func fromQuestionRow(q sqlcgen.GetQuestionByIDRow) *sourceQuestionInfo {
	qid := q.ID
	suppress := domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus:        q.PoolStatus,
		AnswerSource:      q.AnswerSource,
		HasAnswerConflict: q.HasAnswerConflict,
		MathWitnessStatus: q.MathWitnessStatus,
		IsPlaceholderStem: q.IsPlaceholderStem,
		AnalysisLatex:     q.AnalysisLatex,
		PartsJSON:         q.Parts,
	})
	ana := q.AnalysisLatex
	if suppress {
		ana = ""
	}
	return &sourceQuestionInfo{
		ID:                 q.ID,
		QuestionID:         &qid,
		MaxScore:           q.DefaultMaxScore,
		StemLatex:          q.StemLatex,
		AnalysisLatex:      ana,
		SuppressAIAnalysis: suppress,
		FigureKind:         q.FigureKind,
		FigureSvg:          q.FigureSvg,
		FigureImageKey:     figurepolicy.ReusableImageKey(q.FigureKind, q.FigureImageKey),
		FigureMode:         q.FigureMode,
		KnowledgePoints:    parseStringSlice(q.KnowledgePoints),
		NormalizedText:     q.NormalizedText,
		Rubric:             parseRubricItems(q.Rubric),
		Parts:              q.Parts,
	}
}

func mistakeFromAny(v any) MistakeRow {
	var m MistakeRow
	raw, _ := json.Marshal(v)
	_ = json.Unmarshal(raw, &m)
	return m
}

func mistakeSliceFromAny[T any](rows []T) []MistakeRow {
	out := make([]MistakeRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, mistakeFromAny(r))
	}
	return out
}

func normalizeHistoryResultIDs(raw []string) []string {
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, id := range raw {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	if len(out) > 100 {
		return out[len(out)-100:]
	}
	return out
}

func extractMistakeHistory(m *MistakeRow) []string {
	if m == nil {
		return nil
	}
	hist := parseStringSlice(m.HistoryResultIds)
	if len(hist) > 0 {
		if m.QuestionResultID != nil && *m.QuestionResultID != "" {
			hist = append(hist, *m.QuestionResultID)
		}
		return normalizeHistoryResultIDs(hist)
	}
	if m.QuestionResultID != nil && *m.QuestionResultID != "" {
		return []string{*m.QuestionResultID}
	}
	return nil
}

func matchingSlotInfo(questionID *string, slot *sourceQuestionInfo) *sourceQuestionInfo {
	if slot == nil {
		return nil
	}
	if questionID != nil && *questionID != "" {
		if slot.QuestionID == nil || *slot.QuestionID != *questionID {
			return nil
		}
	}
	return slot
}

func withHistoricalIDsTx(ctx context.Context, q *sqlcgen.Queries, results []sqlcgen.QuestionResult) ([]sqlcgen.QuestionResult, error) {
	missingIDs := make([]string, 0)
	for _, r := range results {
		if r.QuestionID == nil || *r.QuestionID == "" {
			missingIDs = append(missingIDs, r.ID)
		}
	}
	if len(missingIDs) == 0 {
		return results, nil
	}
	ms, err := q.ListMistakesByResultIDs(ctx, missingIDs)
	if err != nil {
		return nil, err
	}
	byRes := make(map[string]*string)
	hasKey := make(map[string]bool)
	for _, m := range ms {
		if m.QuestionResultID == nil || m.QuestionID == nil || *m.QuestionID == "" {
			continue
		}
		rid := *m.QuestionResultID
		if !hasKey[rid] {
			hasKey[rid] = true
			qid := *m.QuestionID
			byRes[rid] = &qid
		} else if byRes[rid] != nil && *byRes[rid] != *m.QuestionID {
			byRes[rid] = nil
		}
	}
	out := make([]sqlcgen.QuestionResult, len(results))
	copy(out, results)
	for i := range out {
		if out[i].QuestionID != nil && *out[i].QuestionID != "" {
			continue
		}
		if !hasKey[out[i].ID] {
			continue
		}
		if qid := byRes[out[i].ID]; qid != nil {
			out[i].QuestionID = qid
		} else {
			out[i].PaperQuestionID = nil
			out[i].PaperItemID = nil
		}
	}
	return out, nil
}

func historicalMistakeRow(
	m MistakeRow,
	res *sqlcgen.QuestionResult,
	slot *sourceQuestionInfo,
	pool *sourceQuestionInfo,
) MistakeRow {
	id := m.QuestionID
	if res != nil && res.QuestionID != nil && *res.QuestionID != "" {
		id = res.QuestionID
	}
	matched := matchingSlotInfo(id, slot)
	conflict := id != nil && m.QuestionID != nil && *id != *m.QuestionID
	lostIdentity := m.QuestionID == nil && slot != nil && matched == nil
	if !conflict && !lostIdentity {
		if slot != nil && matched == nil {
			m.PaperQuestionID = nil
		}
		return m
	}
	src := matched
	if src == nil && pool != nil && id != nil && pool.ID == *id {
		src = pool
	}
	m.QuestionID = id
	if matched != nil {
		mid := matched.ID
		m.PaperQuestionID = &mid
	} else {
		m.PaperQuestionID = nil
	}
	if src != nil {
		m.StemLatex = src.StemLatex
		m.AnalysisLatex = src.AnalysisLatex
		m.FigureImageKey = src.FigureImageKey
		m.FigureSvg = src.FigureSvg
		m.FigureMode = src.FigureMode
		m.NormalizedText = src.NormalizedText
	} else {
		if res != nil && res.WrongExcerptLatex != nil {
			m.StemLatex = *res.WrongExcerptLatex
		} else {
			m.StemLatex = ""
		}
		m.AnalysisLatex = ""
		m.FigureImageKey = nil
		m.FigureSvg = nil
		m.FigureMode = "auto"
		m.NormalizedText = ""
	}
	m.HasEmbedding = false
	m.EmbeddingSpace = ""
	return m
}

func resolveMistakeSourceTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	res sqlcgen.QuestionResult,
	slot *sourceQuestionInfo,
	prev *MistakeRow,
) (orig *sourceQuestionInfo, paperQID *string, reconciledPrev *MistakeRow, err error) {
	qid := res.QuestionID
	if qid == nil && prev != nil {
		qid = prev.QuestionID
	}
	slotID := res.PaperQuestionID
	if slotID == nil {
		slotID = res.PaperItemID
	}
	if slotID == nil && prev != nil {
		slotID = prev.PaperQuestionID
	}
	cand := slot
	if cand == nil && slotID != nil && *slotID != "" {
		pq, gErr := q.GetPaperQuestionByID(ctx, *slotID)
		if gErr == nil {
			cand = fromPaperQuestionRow(pq)
		} else if !db.IsNotFound(gErr) {
			return nil, nil, nil, gErr
		}
	}
	matched := matchingSlotInfo(qid, cand)
	var pool *sourceQuestionInfo
	if matched != nil && matched.QuestionID != nil && *matched.QuestionID != "" {
		if pq, gErr := q.GetQuestionByID(ctx, *matched.QuestionID); gErr == nil && domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
			PoolStatus:        pq.PoolStatus,
			AnswerSource:      pq.AnswerSource,
			HasAnswerConflict: pq.HasAnswerConflict,
			MathWitnessStatus: pq.MathWitnessStatus,
			IsPlaceholderStem: pq.IsPlaceholderStem,
			AnalysisLatex:     pq.AnalysisLatex,
			PartsJSON:         pq.Parts,
		}) {
			cp := *matched
			cp.AnalysisLatex = ""
			cp.SuppressAIAnalysis = true
			matched = &cp
		}
	}
	if matched == nil && qid != nil && *qid != "" {
		pq, gErr := q.GetQuestionByID(ctx, *qid)
		if gErr == nil {
			pool = fromQuestionRow(pq)
		} else if !db.IsNotFound(gErr) {
			return nil, nil, nil, gErr
		}
	}
	orig = matched
	if orig == nil {
		orig = pool
	}
	if matched != nil {
		id := matched.ID
		paperQID = &id
	}
	if prev != nil {
		candForHist := cand
		if matched != nil {
			candForHist = matched
		}
		r := historicalMistakeRow(*prev, &res, candForHist, pool)
		reconciledPrev = &r
	}
	return orig, paperQID, reconciledPrev, nil
}
