package grader

import (
	"context"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

const InconsistentStandardMsg = "原题与当前试卷不一致，请核对历史题目后手动改判"

type SyncMistakeOut struct {
	MistakeID             string
	FigureImageKey        *string
	RetiredFigureKeys     []string
	RetiredCorrectionKeys []string
}

type mistakeSnapshot struct {
	ID                string
	OwnerID           string
	QuestionResultID  *string
	PaperQuestionID   *string
	QuestionID        *string
	Title             string
	StemLatex         string
	StudentWrongLatex string
	AnalysisLatex     string
	FigureSvg         *string
	FigureImageKey    *string
	FigureMode        string
	TopicIDs          []byte
	Favorite          bool
	Mastered          bool
	Corrections       []byte
	SimilarItems      []byte
	AttemptCount      int32
	HistoryResultIDs  []string
	NormalizedText    string
	HasEmbedding      bool
	EmbeddingSpace    string
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

func snapFromLocked(m sqlcgen.LockMistakeByIDRow) mistakeSnapshot {
	return mistakeSnapshot{
		ID: m.ID, OwnerID: m.OwnerID, QuestionResultID: m.QuestionResultID, PaperQuestionID: m.PaperQuestionID,
		QuestionID: m.QuestionID, Title: m.Title, StemLatex: m.StemLatex, StudentWrongLatex: m.StudentWrongLatex,
		AnalysisLatex: m.AnalysisLatex, FigureSvg: m.FigureSvg, FigureImageKey: m.FigureImageKey,
		FigureMode: m.FigureMode, TopicIDs: m.TopicIds, Favorite: m.Favorite, Mastered: m.Mastered,
		Corrections: m.Corrections, SimilarItems: m.SimilarItems, AttemptCount: m.AttemptCount,
		HistoryResultIDs: parseStringSliceJSON(m.HistoryResultIds), NormalizedText: m.NormalizedText,
		HasEmbedding: m.HasEmbedding, EmbeddingSpace: m.EmbeddingSpace, CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt,
	}
}

type mistakeSourceInfo struct {
	StemLatex          string
	AnalysisLatex      string
	SuppressAIAnalysis bool
	FigureSvg          *string
	FigureImageKey     *string
	FigureMode         string
	KnowledgePoints    []string
	PaperQuestionID    *string
	HasOriginal        bool
}

func resolveMistakeSourceTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	res sqlcgen.QuestionResult,
	slot *sqlcgen.ListPaperQuestionsByPaperIDRow,
	prev *mistakeSnapshot,
) mistakeSourceInfo {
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
	var matchedSlot *sqlcgen.ListPaperQuestionsByPaperIDRow
	if slot != nil {
		if qid == nil || slot.QuestionID == *qid {
			matchedSlot = slot
		}
	} else if slotID != nil && *slotID != "" {
		if pq, err := q.GetPaperQuestionByID(ctx, *slotID); err == nil {
			if qid == nil || pq.QuestionID == *qid {
				cp := sqlcgen.ListPaperQuestionsByPaperIDRow(pq)
				matchedSlot = &cp
			}
		}
	}
	if matchedSlot != nil {
		id := matchedSlot.ID
		ana := matchedSlot.AnalysisLatex
		suppress := matchedSlot.AnswerSource == "ai_unverified" ||
			hasUnresolvedAIWarningInTextOrParts(matchedSlot.AnalysisLatex, matchedSlot.Parts)
		if matchedSlot.QuestionID != "" {
			if poolQ, err := q.GetQuestionByID(ctx, matchedSlot.QuestionID); err == nil {
				if isUnverifiedAIQuestion(poolQ.PoolStatus, poolQ.AnswerSource) ||
					hasUnresolvedAIWarningInTextOrParts(poolQ.AnalysisLatex, poolQ.Parts) {
					ana = ""
					suppress = true
				}
			}
		} else if isUnverifiedAIQuestion("", matchedSlot.AnswerSource) {
			suppress = true
		}
		if suppress {
			ana = ""
		}
		return mistakeSourceInfo{
			StemLatex: matchedSlot.StemLatex, AnalysisLatex: ana, SuppressAIAnalysis: suppress,
			FigureSvg: matchedSlot.FigureSvg, FigureImageKey: figurepolicy.ReusableImageKey(matchedSlot.FigureKind, matchedSlot.FigureImageKey),
			FigureMode: matchedSlot.FigureMode, KnowledgePoints: parseStringSliceJSON(matchedSlot.KnowledgePoints),
			PaperQuestionID: &id, HasOriginal: true,
		}
	}
	if qid != nil && *qid != "" {
		if poolQ, err := q.GetQuestionByID(ctx, *qid); err == nil {
			ana := poolQ.AnalysisLatex
			suppress := isUnverifiedAIQuestion(poolQ.PoolStatus, poolQ.AnswerSource) ||
				hasUnresolvedAIWarningInTextOrParts(poolQ.AnalysisLatex, poolQ.Parts)
			if suppress {
				ana = ""
			}
			return mistakeSourceInfo{
				StemLatex: poolQ.StemLatex, AnalysisLatex: ana, SuppressAIAnalysis: suppress,
				FigureSvg: poolQ.FigureSvg, FigureImageKey: figurepolicy.ReusableImageKey(poolQ.FigureKind, poolQ.FigureImageKey),
				FigureMode: poolQ.FigureMode, KnowledgePoints: parseStringSliceJSON(poolQ.KnowledgePoints),
				PaperQuestionID: nil, HasOriginal: true,
			}
		}
	}
	return mistakeSourceInfo{}
}

// SyncMistakeTx mirrors apps/worker/src/results.ts syncMistake inside the caller's transaction.
// Caller must respect the 13-table topological lock order: ... -> submissions -> question_results -> users -> mistakes.
func SyncMistakeTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	ownerID string,
	res sqlcgen.QuestionResult,
	slot *sqlcgen.ListPaperQuestionsByPaperIDRow,
	autoLocalEmbed bool,
	croppedFigureKey *string,
	hideAnalysis bool,
) (*SyncMistakeOut, error) {
	out := &SyncMistakeOut{}
	owner, err := q.GetUserByID(ctx, ownerID)
	if err != nil {
		return out, nil
	}
	isStudent := owner.Role == "student"
	if isStudent {
		if _, err := q.LockUserByID(ctx, ownerID); err != nil {
			return out, err
		}
	}

	byRes, err := q.ListMistakesByOwnerAndResultID(ctx, sqlcgen.ListMistakesByOwnerAndResultIDParams{
		OwnerID: ownerID, QuestionResultID: &res.ID,
	})
	if err != nil {
		return out, err
	}
	effQID := res.QuestionID
	if effQID == nil && len(byRes) > 0 {
		effQID = byRes[0].QuestionID
	}
	if effQID == nil && slot != nil && slot.QuestionID != "" {
		qidCopy := slot.QuestionID
		effQID = &qidCopy
	}
	var candIDs []string
	seen := make(map[string]bool)
	for _, m := range byRes {
		if !seen[m.ID] {
			seen[m.ID] = true
			candIDs = append(candIDs, m.ID)
		}
	}
	if isStudent && effQID != nil && *effQID != "" {
		byQ, err := q.ListMistakesByOwnerAndQuestionID(ctx, sqlcgen.ListMistakesByOwnerAndQuestionIDParams{
			OwnerID: ownerID, QuestionID: effQID,
		})
		if err != nil {
			return out, err
		}
		for _, m := range byQ {
			if !seen[m.ID] {
				seen[m.ID] = true
				candIDs = append(candIDs, m.ID)
			}
		}
	}
	sort.Strings(candIDs)
	var locked []mistakeSnapshot
	for _, cid := range candIDs {
		lm, err := q.LockMistakeByID(ctx, cid)
		if err != nil {
			if db.IsNotFound(err) {
				continue
			}
			return out, err
		}
		locked = append(locked, snapFromLocked(lm))
	}

	if isStudent {
		return syncStudentMistakeTx(ctx, q, ownerID, res, slot, effQID, locked, autoLocalEmbed, croppedFigureKey, hideAnalysis)
	}

	var existing *mistakeSnapshot
	for i := range locked {
		if derefStr(locked[i].QuestionResultID) == res.ID {
			existing = &locked[i]
			break
		}
	}

	if !isConfirmedWrongResultTx(ctx, q, res) {
		if existing != nil {
			if existing.FigureImageKey != nil && *existing.FigureImageKey != "" {
				out.RetiredFigureKeys = append(out.RetiredFigureKeys, *existing.FigureImageKey)
			}
			out.RetiredCorrectionKeys = append(out.RetiredCorrectionKeys, collectCorrectionKeys(existing.Corrections)...)
			if err := q.DeleteMistakeByID(ctx, existing.ID); err != nil {
				return out, err
			}
		}
		return out, nil
	}

	src := resolveMistakeSourceTx(ctx, q, res, slot, existing)

	stem := src.StemLatex
	if !src.HasOriginal {
		if existing != nil && existing.StemLatex != "" {
			stem = existing.StemLatex
		} else if res.WrongExcerptLatex != nil {
			stem = *res.WrongExcerptLatex
		}
	}
	analysis := ""
	if !hideAnalysis && !src.SuppressAIAnalysis {
		analysis = firstNonEmpty(src.AnalysisLatex, func() string {
			if existing != nil {
				return existing.AnalysisLatex
			}
			return ""
		}())
		if hasUnresolvedAIWarningText(analysis) {
			analysis = ""
		}
	}
	figSvg := src.FigureSvg
	if !src.HasOriginal && existing != nil {
		figSvg = existing.FigureSvg
	}
	var figKey *string
	figMode := "auto"
	if src.HasOriginal && (src.FigureImageKey != nil || src.FigureSvg != nil || croppedFigureKey == nil) {
		figKey = src.FigureImageKey
		figMode = firstNonEmpty(src.FigureMode, "auto")
		if existing != nil && existing.FigureImageKey != nil && derefStr(figKey) != *existing.FigureImageKey {
			out.RetiredFigureKeys = append(out.RetiredFigureKeys, *existing.FigureImageKey)
		}
	} else if croppedFigureKey != nil && *croppedFigureKey != "" {
		if existing != nil && existing.FigureImageKey != nil && *croppedFigureKey != *existing.FigureImageKey {
			out.RetiredFigureKeys = append(out.RetiredFigureKeys, *existing.FigureImageKey)
		}
		figKey = croppedFigureKey
		figMode = "image"
	} else if existing != nil {
		figKey = existing.FigureImageKey
		figMode = existing.FigureMode
	}

	normText := agent.NormalizeLatexForSearch(stem, src.KnowledgePoints)
	textUnchanged := existing != nil && existing.NormalizedText == normText
	vecLit, embSpace := "", ""
	if !textUnchanged && autoLocalEmbed {
		inText := normText
		if inText == "" {
			inText = stem
		}
		vecLit = pgvector.NewVector(agent.LocalTextEmbedding1536(inText)).String()
		embSpace = agent.LocalEmbeddingSpace
	}

	histIDs := []string{res.ID}
	if isStudent && existing != nil {
		histIDs = normalizeHistoryIDs(append(existing.HistoryResultIDs, res.ID))
	}
	mistakeID := uuid.NewString()
	title := "第 " + res.QuestionNo + " 题"
	topicIDs, corrections, similarItems := []byte("[]"), []byte("[]"), []byte("[]")
	favorite, mastered := false, false
	createdAt := NextMonotonicTime()
	if existing != nil {
		mistakeID = existing.ID
		title = existing.Title
		topicIDs, corrections, similarItems = nonEmptyArrayBytes(existing.TopicIDs), nonEmptyArrayBytes(existing.Corrections), nonEmptyArrayBytes(existing.SimilarItems)
		favorite, mastered = existing.Favorite, existing.Mastered
		if isStudent && mastered && !containsStr(existing.HistoryResultIDs, res.ID) {
			mastered = false
		}
		createdAt = existing.CreatedAt
	}
	if effQID == nil && existing != nil {
		effQID = existing.QuestionID
	}
	saved, err := q.UpsertMistake(ctx, sqlcgen.UpsertMistakeParams{
		ID: mistakeID, OwnerID: ownerID, QuestionResultID: &res.ID, PaperQuestionID: src.PaperQuestionID,
		QuestionID: effQID, Title: title, StemLatex: stem, StudentWrongLatex: res.StudentAnswerLatex,
		AnalysisLatex: analysis, FigureSvg: figSvg, FigureImageKey: figKey, FigureMode: figMode,
		TopicIds: topicIDs, Favorite: favorite, Mastered: mastered, Corrections: corrections,
		SimilarItems: similarItems, AttemptCount: int32(max(1, len(histIDs))),
		HistoryResultIds: mustMarshalNoEscape(histIDs), NormalizedText: normText,
		Column21: vecLit, EmbeddingSpace: embSpace, CreatedAt: createdAt, UpdatedAt: NextMonotonicTime(),
		Column25: textUnchanged,
	})
	if err != nil {
		return out, err
	}
	out.MistakeID = saved.ID
	out.FigureImageKey = saved.FigureImageKey
	return out, nil
}
