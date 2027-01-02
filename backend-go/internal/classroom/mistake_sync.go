package classroom

import (
	"bytes"
	"context"
	"encoding/json"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

var reNatChunk = regexp.MustCompile(`\d+|\D+`)

type draftStandardDoc struct {
	Status           string           `json:"status"`
	SolvingStartedAt *string          `json:"solvingStartedAt"`
	Questions        []draftStandardQ `json:"questions"`
}

type draftStandardQ struct {
	No               string          `json:"no"`
	Kind             string          `json:"kind"`
	StemLatex        string          `json:"stemLatex"`
	AnswerLatex      string          `json:"answerLatex"`
	AnalysisLatex    string          `json:"analysisLatex"`
	Rubric           json.RawMessage `json:"rubric"`
	TeacherConfirmed bool            `json:"teacherConfirmed,omitempty"`
}

func parseDraftStandard(raw []byte) *draftStandardDoc {
	if len(bytes.TrimSpace(raw)) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil
	}
	var ds draftStandardDoc
	if err := json.Unmarshal(raw, &ds); err != nil {
		return nil
	}
	return &ds
}

func isSolveLeaseActive(raw []byte, now time.Time) bool {
	ds := parseDraftStandard(raw)
	if ds == nil || ds.Status != "solving" || ds.SolvingStartedAt == nil {
		return false
	}
	started, err := time.Parse(time.RFC3339Nano, *ds.SolvingStartedAt)
	if err != nil {
		return false
	}
	return now.Sub(started) < solveLeaseDuration
}

func isAutoDraftPaper(sourceKind string, sourceFiles []byte) bool {
	return sourceKind == "draft" && !hasNonEmptyArray(sourceFiles)
}

func hasNonEmptyArray(raw []byte) bool {
	t := bytes.TrimSpace(raw)
	if len(t) < 2 || t[0] != '[' || t[len(t)-1] != ']' {
		return false
	}
	return len(bytes.TrimSpace(t[1:len(t)-1])) > 0
}

func normalizeQuestionNo(raw string) string {
	return qno.CanonicalSlotNo(raw)
}

func naturalQuestionCompare(a, b string) int {
	ca := reNatChunk.FindAllString(normalizeQuestionNo(a), -1)
	cb := reNatChunk.FindAllString(normalizeQuestionNo(b), -1)
	for i := 0; i < len(ca) && i < len(cb); i++ {
		na, errA := strconv.Atoi(ca[i])
		nb, errB := strconv.Atoi(cb[i])
		if errA == nil && errB == nil {
			if na != nb {
				if na < nb {
					return -1
				}
				return 1
			}
		} else if ca[i] != cb[i] {
			return strings.Compare(ca[i], cb[i])
		}
	}
	return len(ca) - len(cb)
}

func buildAnswerSliceURL(qr sqlcgen.ListQuestionResultsBySubmissionRow) *string {
	hasEvidence := (qr.AnswerSliceKey != nil && *qr.AnswerSliceKey != "") ||
		hasNonEmptyArray(qr.AnswerRegions) || qr.AnchorY != nil
	if !hasEvidence {
		return nil
	}
	ver := deref(qr.AnswerSliceKey)
	if ver == "" {
		ver = formatTime(qr.UpdatedAt)
	}
	u := "/api/results/" + url.PathEscape(qr.ID) + "/slice?v=" + url.QueryEscape(ver)
	return &u
}

func matchingSlot(questionID *string, slot *sqlcgen.ListPaperQuestionsLiteByIDsRow) *sqlcgen.ListPaperQuestionsLiteByIDsRow {
	if slot == nil {
		return nil
	}
	if questionID != nil && *questionID != "" && slot.QuestionID != *questionID {
		return nil
	}
	return slot
}

func withHistoricalIDs(ctx context.Context, q *sqlcgen.Queries, results []sqlcgen.ListQuestionResultsBySubmissionRow) ([]sqlcgen.ListQuestionResultsBySubmissionRow, error) {
	var missing []string
	for _, r := range results {
		if r.QuestionID == nil || *r.QuestionID == "" {
			missing = append(missing, r.ID)
		}
	}
	if len(missing) == 0 {
		return results, nil
	}
	hRows, err := q.ListHistoricalMistakeQIDsByResults(ctx, uniqueStrings(missing))
	if err != nil {
		return nil, err
	}
	byRes := make(map[string]*string)
	conflict := make(map[string]bool)
	for _, h := range hRows {
		if h.QuestionResultID == nil || h.QuestionID == nil {
			continue
		}
		rid := *h.QuestionResultID
		if prev, ok := byRes[rid]; !ok {
			qidCopy := *h.QuestionID
			byRes[rid] = &qidCopy
		} else if prev != nil && *prev != *h.QuestionID {
			conflict[rid] = true
			byRes[rid] = nil
		}
	}
	out := make([]sqlcgen.ListQuestionResultsBySubmissionRow, len(results))
	for i, r := range results {
		out[i] = r
		if r.QuestionID != nil && *r.QuestionID != "" {
			continue
		}
		if conflict[r.ID] {
			out[i].PaperQuestionID = nil
			out[i].PaperItemID = nil
		} else if qid, ok := byRes[r.ID]; ok && qid != nil {
			out[i].QuestionID = qid
		}
	}
	return out, nil
}

func historicalMistakeView(
	m sqlcgen.GetMistakeLiteByIDRow,
	qr *sqlcgen.ListQuestionResultsBySubmissionRow,
	slot *sqlcgen.ListPaperQuestionsLiteByIDsRow,
	pool *sqlcgen.ListPoolQuestionsLiteByIDsRow,
) sqlcgen.GetMistakeLiteByIDRow {
	id := m.QuestionID
	if qr != nil && qr.QuestionID != nil && *qr.QuestionID != "" {
		id = qr.QuestionID
	}
	matched := matchingSlot(id, slot)
	conflict := id != nil && *id != "" && m.QuestionID != nil && *m.QuestionID != "" && *id != *m.QuestionID
	lostIdentity := (m.QuestionID == nil || *m.QuestionID == "") && slot != nil && matched == nil
	if !conflict && !lostIdentity {
		if slot != nil && matched == nil {
			m.PaperQuestionID = nil
		}
		return m
	}
	m.QuestionID = id
	if matched != nil {
		idCopy := matched.ID
		m.PaperQuestionID = &idCopy
		ana := matched.AnalysisLatex
		if isPaperSlotUnverified(matched) {
			ana = ""
		}
		m.StemLatex, m.AnalysisLatex = matched.StemLatex, ana
		m.FigureImageKey, m.FigureSvg, m.FigureMode = figurepolicy.ReusableImageKey(matched.FigureKind, matched.FigureImageKey), matched.FigureSvg, matched.FigureMode
		m.NormalizedText = matched.NormalizedText
	} else {
		m.PaperQuestionID = nil
		if pool != nil && id != nil && pool.ID == *id {
			ana := pool.AnalysisLatex
			if isPoolQuestionUnverified(pool) {
				ana = ""
			}
			m.StemLatex, m.AnalysisLatex = pool.StemLatex, ana
			m.FigureImageKey, m.FigureSvg, m.FigureMode = figurepolicy.ReusableImageKey(pool.FigureKind, pool.FigureImageKey), pool.FigureSvg, pool.FigureMode
			m.NormalizedText = pool.NormalizedText
		} else {
			m.StemLatex = ""
			if qr != nil {
				m.StemLatex = deref(qr.WrongExcerptLatex)
			}
			m.AnalysisLatex, m.FigureImageKey, m.FigureSvg, m.FigureMode, m.NormalizedText = "", nil, nil, "auto", ""
		}
	}
	m.HasEmbedding, m.EmbeddingSpace = false, ""
	return m
}

func extractMistakeHistory(m sqlcgen.GetMistakeLiteByIDRow) []string {
	hist := parseStringSlice(m.HistoryResultIds)
	if len(hist) > 0 {
		if m.QuestionResultID != nil && *m.QuestionResultID != "" && !containsStr(hist, *m.QuestionResultID) {
			hist = append(hist, *m.QuestionResultID)
		}
		return normalizeHistoryIDs(hist)
	}
	if m.QuestionResultID != nil && *m.QuestionResultID != "" {
		return []string{*m.QuestionResultID}
	}
	return nil
}

func normalizeHistoryIDs(ids []string) []string {
	seen := make(map[string]struct{}, len(ids))
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	if len(out) > 100 {
		out = out[len(out)-100:]
	}
	return out
}

func isWrongVerdict(v string) bool {
	return v == "wrong" || v == "partial" || v == "blank"
}

func isUnverifiedAIQuestion(poolStatus, answerSource string) bool {
	if poolStatus != "" {
		return poolStatus != "verified" && answerSource != "official" && answerSource != "teacher"
	}
	return answerSource == "ai_generated" || answerSource == "ai_unverified"
}

func hasGradingAnomalies(raw []byte) bool {
	if !hasNonEmptyArray(raw) {
		return false
	}
	var arr []json.RawMessage
	return json.Unmarshal(raw, &arr) == nil && len(arr) > 0
}

func hasUnresolvedAnalysisTextWarning(analysis string) bool {
	return domainpolicy.HasUnresolvedWarning(analysis, nil)
}

func hasUnresolvedAnalysisWarning(analysis string, rawParts []byte) bool {
	return domainpolicy.HasUnresolvedWarning(analysis, rawParts)
}

func isUnverifiedOrWarnedQuestion(poolStatus, answerSource, analysis string, rawParts []byte) bool {
	return domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus:    poolStatus,
		AnswerSource:  answerSource,
		AnalysisLatex: analysis,
		PartsJSON:     rawParts,
	})
}

func isPaperSlotUnverified(pq *sqlcgen.ListPaperQuestionsLiteByIDsRow) bool {
	if pq == nil {
		return false
	}
	return domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus:        pq.PoolStatus,
		AnswerSource:      pq.AnswerSource,
		HasAnswerConflict: pq.HasAnswerConflict,
		MathWitnessStatus: pq.MathWitnessStatus,
		IsPlaceholderStem: pq.IsPlaceholderStem,
		AnalysisLatex:     pq.AnalysisLatex,
		PartsJSON:         pq.Parts,
	})
}

func isPoolQuestionUnverified(q *sqlcgen.ListPoolQuestionsLiteByIDsRow) bool {
	if q == nil {
		return false
	}
	return domainpolicy.IsUnverifiedAIQuestion(domainpolicy.QuestionTrustInput{
		PoolStatus:        q.PoolStatus,
		AnswerSource:      q.AnswerSource,
		HasAnswerConflict: q.HasAnswerConflict,
		MathWitnessStatus: q.MathWitnessStatus,
		IsPlaceholderStem: q.IsPlaceholderStem,
		AnalysisLatex:     q.AnalysisLatex,
		PartsJSON:         q.Parts,
	})
}

func isPendingRecheckBytes(raw []byte) bool {
	if len(raw) < 2 {
		return false
	}
	var rc struct {
		Status string `json:"status"`
	}
	return json.Unmarshal(raw, &rc) == nil && rc.Status == "pending"
}

func isSettledResult(status, verdict, questionNo string, score *float64, reviewHold *string, recheck []byte) bool {
	if status != "ok" || score == nil || verdict == "review" || reviewHold != nil || isPendingRecheckBytes(recheck) || qno.IsPlaceholderQuestionNo(questionNo) {
		return false
	}
	return verdict == "correct" || isWrongVerdict(verdict)
}

func isConfirmedWrongResult(status, verdict, questionNo string, score *float64, maxScore float64, reviewHold *string, recheck []byte) bool {
	if !isSettledResult(status, verdict, questionNo, score, reviewHold, recheck) || !isWrongVerdict(verdict) {
		return false
	}
	return *score < maxScore || (maxScore == 0 && *score == 0)
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func strPtrOrNil(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func containsStr(ss []string, target string) bool {
	for _, s := range ss {
		if s == target {
			return true
		}
	}
	return false
}

func uniqueStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func parseStringSlice(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func parseSourceAssets(raw []byte) []SourceAsset {
	if len(raw) == 0 {
		return []SourceAsset{}
	}
	var out []SourceAsset
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []SourceAsset{}
	}
	return out
}

func parseCorrections(raw []byte) []CorrectionRecord {
	if len(raw) == 0 {
		return []CorrectionRecord{}
	}
	var out []CorrectionRecord
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []CorrectionRecord{}
	}
	return out
}

func (s *Service) cleanupRetiredFigureKeys(ctx context.Context, keys []string) {
	if s.store == nil || len(keys) == 0 {
		return
	}
	for _, k := range uniqueStrings(keys) {
		cnt, err := s.q.CountFigureKeyReferences(ctx, k)
		if err == nil && cnt == 0 {
			_ = s.store.Delete(ctx, k)
		}
	}
}

func computeLocalOrEmptyVector(text string, useLocal bool) (string, string) {
	if !useLocal {
		return "", ""
	}
	return papers.LocalTextEmbeddingVectorLiteral(text), localEmbeddingSpace
}

func ignoreNotFound(err error) error {
	if db.IsNotFound(err) {
		return nil
	}
	return err
}
