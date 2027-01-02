package grader

import (
	"bytes"
	"context"
	"encoding/json"
	"sort"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// CorrectionAIReview matches @hongbi/schema correctionAiReview.
type CorrectionAIReview struct {
	Verdict         string   `json:"verdict"`
	Summary         string   `json:"summary"`
	MissingPoints   []string `json:"missingPoints"`
	SuggestMastered bool     `json:"suggestMastered"`
	Model           string   `json:"model"`
	CheckedAt       string   `json:"checkedAt"`
	AntiOracle      bool     `json:"antiOracle,omitempty"`
}

// CorrectionEntry matches @hongbi/schema correction.
type CorrectionEntry struct {
	CreatedAt string              `json:"createdAt"`
	Answer    string              `json:"answer"`
	Note      *string             `json:"note,omitempty"`
	ImageKey  *string             `json:"imageKey,omitempty"`
	ImageMime *string             `json:"imageMime,omitempty"`
	AIReview  *CorrectionAIReview `json:"aiReview,omitempty"`
}

// MistakeSource matches @hongbi/schema mistakeSource.
type MistakeSource struct {
	BatchID          string  `json:"batchId"`
	BatchTitle       string  `json:"batchTitle"`
	SubmissionID     string  `json:"submissionId"`
	SubmissionLabel  string  `json:"submissionLabel"`
	QuestionResultID string  `json:"questionResultId"`
	QuestionNo       string  `json:"questionNo"`
	Page             *int32  `json:"page"`
	ClassID          *string `json:"classId,omitempty"`
	ClassName        string  `json:"className,omitempty"`
	StudentID        *string `json:"studentId,omitempty"`
}

// MistakeMatchMeta matches @hongbi/schema mistakeMatchMeta.
type MistakeMatchMeta struct {
	Score        int      `json:"score"`
	Tier         string   `json:"tier"`
	Label        string   `json:"label"`
	Channels     []string `json:"channels"`
	MatchedTerms []string `json:"matchedTerms"`
	Reason       string   `json:"reason,omitempty"`
}

// MistakeView matches @hongbi/schema mistakeView.
type MistakeView struct {
	ID                string            `json:"id"`
	OwnerID           string            `json:"ownerId"`
	QuestionResultID  *string           `json:"questionResultId"`
	PaperQuestionID   *string           `json:"paperQuestionId"`
	QuestionID        *string           `json:"questionId"`
	Title             string            `json:"title"`
	StemLatex         string            `json:"stemLatex"`
	StudentWrongLatex string            `json:"studentWrongLatex"`
	AnalysisLatex     string            `json:"analysisLatex"`
	FigureSvg         *string           `json:"figureSvg"`
	FigureImageKey    *string           `json:"figureImageKey"`
	FigureMode        string            `json:"figureMode"`
	TopicIDs          []string          `json:"topicIds"`
	Favorite          bool              `json:"favorite"`
	Mastered          bool              `json:"mastered"`
	Corrections       []CorrectionEntry `json:"corrections"`
	SimilarItems      json.RawMessage   `json:"similarItems"`
	AttemptCount      int32             `json:"attemptCount"`
	HistoryResultIDs  []string          `json:"historyResultIds"`
	NormalizedText    string            `json:"normalizedText"`
	EmbeddingSpace    string            `json:"embeddingSpace"`
	HasEmbedding      bool              `json:"hasEmbedding"`
	CreatedAt         string            `json:"createdAt"`
	UpdatedAt         string            `json:"updatedAt"`
	Parts             json.RawMessage   `json:"parts"`
	OptionsJson       json.RawMessage   `json:"optionsJson"`
	StructuredOptions json.RawMessage   `json:"structuredOptions"`
	OptionLayout      string            `json:"optionLayout"`
	FigureKind        string            `json:"figureKind"`
	AnswerSource      string            `json:"answerSource"`
	AnswerSliceURL    *string           `json:"answerSliceUrl"`
	Source            *MistakeSource    `json:"source"`
	MatchMeta         *MistakeMatchMeta `json:"matchMeta,omitempty"`
}

// StudentCorrectionView matches studentMistakeView.corrections[].
type StudentCorrectionView struct {
	Index     int                 `json:"index"`
	CreatedAt string              `json:"createdAt"`
	Answer    string              `json:"answer"`
	Note      *string             `json:"note,omitempty"`
	HasImage  bool                `json:"hasImage"`
	ImageMime *string             `json:"imageMime"`
	AIReview  *CorrectionAIReview `json:"aiReview,omitempty"`
}

// StudentMistakeSource matches studentMistakeView.source.
type StudentMistakeSource struct {
	ClassID          *string `json:"classId"`
	ClassName        string  `json:"className"`
	AssignmentID     *string `json:"assignmentId"`
	AssignmentTitle  string  `json:"assignmentTitle"`
	QuestionResultID string  `json:"questionResultId"`
	QuestionNo       string  `json:"questionNo"`
	Page             *int32  `json:"page"`
	ShowAnswers      bool    `json:"showAnswers"`
}

// StudentMistakeView matches @hongbi/schema studentMistakeView.
type StudentMistakeView struct {
	ID                string                  `json:"id"`
	QuestionID        *string                 `json:"questionId"`
	AttemptCount      int32                   `json:"attemptCount"`
	Title             string                  `json:"title"`
	StemLatex         string                  `json:"stemLatex"`
	StudentWrongLatex string                  `json:"studentWrongLatex"`
	AnalysisLatex     string                  `json:"analysisLatex"`
	FigureSvg         *string                 `json:"figureSvg"`
	HasFigureImage    bool                    `json:"hasFigureImage"`
	FigureMode        string                  `json:"figureMode"`
	Parts             json.RawMessage         `json:"parts"`
	OptionsJson       json.RawMessage         `json:"optionsJson"`
	StructuredOptions json.RawMessage         `json:"structuredOptions"`
	OptionLayout      string                  `json:"optionLayout"`
	FigureKind        string                  `json:"figureKind"`
	AnswerSource      string                  `json:"answerSource"`
	AnswerSliceURL    *string                 `json:"answerSliceUrl"`
	Favorite          bool                    `json:"favorite"`
	Mastered          bool                    `json:"mastered"`
	CorrectionCount   int                     `json:"correctionCount"`
	Corrected         bool                    `json:"corrected"`
	Corrections       []StudentCorrectionView `json:"corrections"`
	Source            *StudentMistakeSource   `json:"source"`
	MatchMeta         *MistakeMatchMeta       `json:"matchMeta,omitempty"`
	CreatedAt         string                  `json:"createdAt"`
	UpdatedAt         string                  `json:"updatedAt"`
}

type mistakeDBRow struct {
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
	HistoryResultIDs  []byte
	NormalizedText    string
	HasEmbedding      bool
	EmbeddingSpace    string
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

func rowFromGetMistake(m sqlcgen.GetMistakeByIDRow) mistakeDBRow {
	return mistakeDBRow{
		ID: m.ID, OwnerID: m.OwnerID, QuestionResultID: m.QuestionResultID, PaperQuestionID: m.PaperQuestionID,
		QuestionID: m.QuestionID, Title: m.Title, StemLatex: m.StemLatex, StudentWrongLatex: m.StudentWrongLatex,
		AnalysisLatex: m.AnalysisLatex, FigureSvg: m.FigureSvg, FigureImageKey: m.FigureImageKey,
		FigureMode: m.FigureMode, TopicIDs: m.TopicIds, Favorite: m.Favorite, Mastered: m.Mastered,
		Corrections: m.Corrections, SimilarItems: m.SimilarItems, AttemptCount: m.AttemptCount,
		HistoryResultIDs: m.HistoryResultIds, NormalizedText: m.NormalizedText, HasEmbedding: m.HasEmbedding,
		EmbeddingSpace: m.EmbeddingSpace, CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt,
	}
}

func rowFromLockMistake(m sqlcgen.LockMistakeByIDRow) mistakeDBRow {
	return rowFromGetMistake(sqlcgen.GetMistakeByIDRow(m))
}

func rowFromUpdateCorrections(m sqlcgen.UpdateMistakeCorrectionsRow) mistakeDBRow {
	return rowFromGetMistake(sqlcgen.GetMistakeByIDRow(m))
}

func (s *Service) attachTeacherSources(ctx context.Context, rows []mistakeDBRow, metaMap map[string]*MistakeMatchMeta) ([]MistakeView, error) {
	if len(rows) == 0 {
		return []MistakeView{}, nil
	}
	var resIDs []string
	ownerSet := make(map[string]bool)
	for _, m := range rows {
		ownerSet[m.OwnerID] = true
		if m.QuestionResultID != nil && *m.QuestionResultID != "" {
			resIDs = append(resIDs, *m.QuestionResultID)
		}
	}
	resIDs = uniqueSortedStrings(resIDs)
	singleOwner := ""
	if len(ownerSet) == 1 {
		singleOwner = rows[0].OwnerID
	}
	srcByQR := make(map[string]sqlcgen.ListMistakeSourcesByResultIDsRow)
	if len(resIDs) > 0 {
		if srRows, err := s.q.ListMistakeSourcesByResultIDs(ctx, sqlcgen.ListMistakeSourcesByResultIDsParams{
			Column1: resIDs, Column2: singleOwner,
		}); err == nil {
			for _, sr := range srRows {
				srcByQR[sr.QuestionResultID] = sr
			}
		}
	}
	var qIDs, pqIDs []string
	for _, m := range rows {
		if m.QuestionID != nil && *m.QuestionID != "" {
			qIDs = append(qIDs, *m.QuestionID)
		}
		if m.PaperQuestionID != nil && *m.PaperQuestionID != "" {
			pqIDs = append(pqIDs, *m.PaperQuestionID)
		}
		if m.QuestionResultID != nil {
			if sr, ok := srcByQR[*m.QuestionResultID]; ok && sr.BatchOwnerID == m.OwnerID {
				if sr.QrQuestionID != nil && *sr.QrQuestionID != "" {
					qIDs = append(qIDs, *sr.QrQuestionID)
				}
				if sr.QrPaperQuestionID != nil && *sr.QrPaperQuestionID != "" {
					pqIDs = append(pqIDs, *sr.QrPaperQuestionID)
				}
			}
		}
	}
	poolByID := make(map[string]sqlcgen.ListPoolQuestionsByIDsRow)
	if uq := uniqueSortedStrings(qIDs); len(uq) > 0 {
		if ps, err := s.q.ListPoolQuestionsByIDs(ctx, uq); err == nil {
			for _, p := range ps {
				poolByID[p.ID] = p
			}
		}
	}
	pqByID := make(map[string]sqlcgen.ListPaperQuestionsByIDsRow)
	if upq := uniqueSortedStrings(pqIDs); len(upq) > 0 {
		if pqs, err := s.q.ListPaperQuestionsByIDs(ctx, upq); err == nil {
			for _, p := range pqs {
				pqByID[p.ID] = p
			}
		}
	}

	out := make([]MistakeView, 0, len(rows))
	for _, m := range rows {
		var authRec *sqlcgen.ListMistakeSourcesByResultIDsRow
		if m.QuestionResultID != nil {
			if sr, ok := srcByQR[*m.QuestionResultID]; ok && sr.BatchOwnerID == m.OwnerID {
				cp := sr
				authRec = &cp
			}
		}
		effQID := m.QuestionID
		if authRec != nil && authRec.QrQuestionID != nil && *authRec.QrQuestionID != "" {
			effQID = authRec.QrQuestionID
		}
		effPQID := m.PaperQuestionID
		if effPQID == nil && authRec != nil {
			if authRec.QrPaperQuestionID != nil {
				effPQID = authRec.QrPaperQuestionID
			} else {
				effPQID = authRec.QrPaperItemID
			}
		}
		var authPool *sqlcgen.ListPoolQuestionsByIDsRow
		if effQID != nil {
			if p, ok := poolByID[*effQID]; ok && p.OwnerID == m.OwnerID {
				cp := p
				authPool = &cp
			}
		}
		var slotRow, matchedSlot *sqlcgen.ListPaperQuestionsByIDsRow
		if effPQID != nil {
			if p, ok := pqByID[*effPQID]; ok && p.OwnerID == m.OwnerID {
				cp := p
				slotRow = &cp
				if effQID == nil || p.QuestionID == *effQID {
					matchedSlot = &cp
				}
			}
		}
		unverifiedAI := (matchedSlot != nil && (isUnverifiedAIQuestion(matchedSlot.PoolStatus, matchedSlot.AnswerSource) || hasUnresolvedAIWarningInTextOrParts(matchedSlot.AnalysisLatex, matchedSlot.Parts))) ||
			(authPool != nil && (isUnverifiedAIQuestion(authPool.PoolStatus, authPool.AnswerSource) || hasUnresolvedAIWarningInTextOrParts(authPool.AnalysisLatex, authPool.Parts))) ||
			hasUnresolvedAIWarningText(m.AnalysisLatex)
		// Historical rebind parity: if the slot was rebound to a different question, detach effPQID
		// and fall back to the authoritative pool question snapshot without leaking unverified AI analysis.
		stemLatex, analysisLatex := m.StemLatex, m.AnalysisLatex
		figSvg, figKey, figMode := m.FigureSvg, m.FigureImageKey, m.FigureMode
		if slotRow != nil && matchedSlot == nil {
			effPQID = nil
			if authPool != nil {
				if authPool.StemLatex != "" {
					stemLatex = authPool.StemLatex
				}
				if authPool.AnalysisLatex != "" && !unverifiedAI {
					analysisLatex = authPool.AnalysisLatex
				}
				figSvg, figKey, figMode = authPool.FigureSvg, authPool.FigureImageKey, authPool.FigureMode
			}
		}
		if unverifiedAI {
			analysisLatex = ""
		}
		partsRaw, optsRaw, structRaw, optLayout, figKind, ansSrc := pickQuestionDisplayMeta(matchedSlot, authPool)
		if unverifiedAI {
			partsRaw = stripPartsAnalysisJSON(partsRaw)
		}
		var src *MistakeSource
		var sliceURL *string
		if authRec != nil {
			var pgPtr *int32
			if authRec.Page >= 1 {
				p := authRec.Page
				pgPtr = &p
			}
			src = &MistakeSource{
				BatchID: authRec.BatchID, BatchTitle: authRec.BatchTitle,
				SubmissionID: authRec.SubmissionID, SubmissionLabel: authRec.SubmissionLabel,
				QuestionResultID: authRec.QuestionResultID, QuestionNo: authRec.QuestionNo,
				Page: pgPtr, StudentID: authRec.StudentID,
			}
			if authRec.ClassID != nil && *authRec.ClassID != "" {
				src.ClassID = authRec.ClassID
				src.ClassName = authRec.ClassName
			}
			sliceURL = BuildAnswerSliceURL(authRec.QuestionResultID, authRec.AnswerSliceKey,
				hasNonEmptyJSONArr(authRec.AnswerRegions), authRec.AnchorY, FormatISOTime(authRec.QrUpdatedAt))
		}
		var mm *MistakeMatchMeta
		if metaMap != nil {
			mm = metaMap[m.ID]
		}
		out = append(out, MistakeView{
			ID: m.ID, OwnerID: m.OwnerID, QuestionResultID: m.QuestionResultID, PaperQuestionID: effPQID,
			QuestionID: effQID, Title: m.Title, StemLatex: stemLatex, StudentWrongLatex: m.StudentWrongLatex,
			AnalysisLatex: analysisLatex, FigureSvg: figSvg, FigureImageKey: figKey,
			FigureMode: figMode, TopicIDs: parseStringSliceJSON(m.TopicIDs), Favorite: m.Favorite,
			Mastered: m.Mastered, Corrections: stripCorrectionsAntiOracle(parseCorrectionsJSON(m.Corrections)),
			SimilarItems: nonEmptyJSONArr(m.SimilarItems), AttemptCount: m.AttemptCount,
			HistoryResultIDs: parseStringSliceJSON(m.HistoryResultIDs), NormalizedText: m.NormalizedText,
			EmbeddingSpace: m.EmbeddingSpace, HasEmbedding: m.HasEmbedding,
			CreatedAt: FormatISOTime(m.CreatedAt), UpdatedAt: FormatISOTime(m.UpdatedAt),
			Parts: partsRaw, OptionsJson: optsRaw, StructuredOptions: structRaw,
			OptionLayout: optLayout, FigureKind: figKind, AnswerSource: ansSrc,
			AnswerSliceURL: sliceURL, Source: src, MatchMeta: mm,
		})
	}
	return out, nil
}

func parseCorrectionsJSON(raw []byte) []CorrectionEntry {
	if len(raw) == 0 {
		return []CorrectionEntry{}
	}
	var out []CorrectionEntry
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []CorrectionEntry{}
	}
	return out
}

func stripCorrectionsAntiOracle(corrs []CorrectionEntry) []CorrectionEntry {
	for i := range corrs {
		if corrs[i].AIReview != nil && corrs[i].AIReview.AntiOracle {
			cp := *corrs[i].AIReview
			cp.AntiOracle = false
			corrs[i].AIReview = &cp
		}
	}
	return corrs
}

func stripPartsAnalysisJSON(raw json.RawMessage) json.RawMessage {
	if !hasNonEmptyJSONArr(raw) {
		return nonEmptyJSONArr(raw)
	}
	var items []map[string]any
	if err := json.Unmarshal(raw, &items); err != nil || len(items) == 0 {
		return json.RawMessage("[]")
	}
	for i := range items {
		items[i]["analysisLatex"] = ""
		if _, ok := items[i]["answerLatex"]; ok {
			items[i]["answerLatex"] = ""
		}
		if _, ok := items[i]["rubric"]; ok {
			items[i]["rubric"] = []any{}
		}
	}
	b, err := MarshalJSONNoEscape(items)
	if err != nil {
		return json.RawMessage("[]")
	}
	return json.RawMessage(b)
}

func hasNonEmptyJSONArr(raw []byte) bool {
	t := bytes.TrimSpace(raw)
	return len(t) >= 2 && t[0] == '[' && t[len(t)-1] == ']' && len(bytes.TrimSpace(t[1:len(t)-1])) > 0
}

func nonEmptyJSONArr(raw []byte) json.RawMessage {
	t := bytes.TrimSpace(raw)
	if len(t) < 2 || t[0] != '[' || t[len(t)-1] != ']' {
		return json.RawMessage("[]")
	}
	return json.RawMessage(t)
}

func uniqueSortedStrings(in []string) []string {
	out := uniqueStrings(in)
	sort.Strings(out)
	return out
}
