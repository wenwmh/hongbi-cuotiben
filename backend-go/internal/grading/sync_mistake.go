package grading

import (
	"context"
	"encoding/json"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

const localEmbeddingSpace = papers.LocalEmbeddingSpace

type syncMistakeOpts struct {
	OwnerID          string
	Result           sqlcgen.QuestionResult
	Slot             *sourceQuestionInfo
	CroppedFigureKey *string
	HideAnalysis     bool
	BatchShowAnswers bool
	Now              time.Time
	RetiredFigures   *[]string
	RetiredCorrs     *[]string
}

func isWrongVerdict(v string) bool {
	return v == "wrong" || v == "partial" || v == "blank"
}

func findMistakeForResultTx(ctx context.Context, q *sqlcgen.Queries, ownerID string, res sqlcgen.QuestionResult) (*MistakeRow, error) {
	byRes, err := q.ListMistakesByOwnerAndResultID(ctx, sqlcgen.ListMistakesByOwnerAndResultIDParams{
		OwnerID:          ownerID,
		QuestionResultID: &res.ID,
	})
	if err != nil {
		return nil, err
	}
	if len(byRes) > 0 {
		m := mistakeFromAny(byRes[0])
		return &m, nil
	}
	u, err := q.GetUserByID(ctx, ownerID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil, nil
		}
		return nil, err
	}
	if u.Role == "student" && res.QuestionID != nil && *res.QuestionID != "" {
		byQ, err := q.ListMistakesByOwnerAndQuestionID(ctx, sqlcgen.ListMistakesByOwnerAndQuestionIDParams{
			OwnerID:    ownerID,
			QuestionID: res.QuestionID,
		})
		if err != nil {
			return nil, err
		}
		rows := mistakeSliceFromAny(byQ)
		for i := range rows {
			for _, rid := range extractMistakeHistory(&rows[i]) {
				if rid == res.ID {
					return &rows[i], nil
				}
			}
		}
		if len(rows) > 0 {
			return &rows[0], nil
		}
	}
	return nil, nil
}

func syncMistakeTx(ctx context.Context, q *sqlcgen.Queries, opts syncMistakeOpts) (*MistakeRow, error) {
	u, err := q.GetUserByID(ctx, opts.OwnerID)
	if err != nil && !db.IsNotFound(err) {
		return nil, err
	}
	isStudent := err == nil && u.Role == "student"
	if isStudent {
		if _, err := q.LockUserByID(ctx, opts.OwnerID); err != nil && !db.IsNotFound(err) {
			return nil, err
		}
	}
	res := opts.Result
	byResRaw, err := q.ListMistakesByOwnerAndResultID(ctx, sqlcgen.ListMistakesByOwnerAndResultIDParams{
		OwnerID:          opts.OwnerID,
		QuestionResultID: &res.ID,
	})
	if err != nil {
		return nil, err
	}
	byRes := mistakeSliceFromAny(byResRaw)
	if res.QuestionID == nil && (len(byRes) == 0 || byRes[0].QuestionID == nil) {
		resolved, hErr := withHistoricalIDsTx(ctx, q, []sqlcgen.QuestionResult{res})
		if hErr != nil {
			return nil, hErr
		}
		res = resolved[0]
	}
	effQID := res.QuestionID
	if effQID == nil && len(byRes) > 0 {
		effQID = byRes[0].QuestionID
	}
	if effQID == nil && opts.Slot != nil {
		effQID = opts.Slot.QuestionID
	}
	var byQ []MistakeRow
	if isStudent && effQID != nil && *effQID != "" {
		raw, qErr := q.ListMistakesByOwnerAndQuestionID(ctx, sqlcgen.ListMistakesByOwnerAndQuestionIDParams{
			OwnerID:    opts.OwnerID,
			QuestionID: effQID,
		})
		if qErr != nil {
			return nil, qErr
		}
		byQ = mistakeSliceFromAny(raw)
	}
	candIDSet := make(map[string]bool)
	for _, m := range byRes {
		candIDSet[m.ID] = true
	}
	for _, m := range byQ {
		candIDSet[m.ID] = true
	}
	candIDs := make([]string, 0, len(candIDSet))
	for id := range candIDSet {
		candIDs = append(candIDs, id)
	}
	sort.Strings(candIDs)
	var locked []MistakeRow
	if len(candIDs) > 0 {
		raw, lErr := q.LockMistakesByIDs(ctx, candIDs)
		if lErr != nil {
			return nil, lErr
		}
		locked = mistakeSliceFromAny(raw)
	}

	if !isStudent {
		return syncTeacherMistakeLockedTx(ctx, q, opts, res, effQID, locked)
	}
	return syncStudentMistakeLockedTx(ctx, q, opts, res, effQID, locked)
}

func syncTeacherMistakeLockedTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	opts syncMistakeOpts,
	res sqlcgen.QuestionResult,
	effQID *string,
	locked []MistakeRow,
) (*MistakeRow, error) {
	var existing *MistakeRow
	for i := range locked {
		if locked[i].QuestionResultID != nil && *locked[i].QuestionResultID == res.ID {
			existing = &locked[i]
			break
		}
	}
	if !isConfirmedWrongResultTx(ctx, q, res) {
		if existing != nil {
			if existing.FigureImageKey != nil && opts.RetiredFigures != nil {
				*opts.RetiredFigures = append(*opts.RetiredFigures, *existing.FigureImageKey)
			}
			if opts.RetiredCorrs != nil {
				*opts.RetiredCorrs = append(*opts.RetiredCorrs, collectMistakeCorrectionImageKeys(existing)...)
			}
			if err := q.DeleteMistakeByID(ctx, existing.ID); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}

	orig, paperQID, prev, err := resolveMistakeSourceTx(ctx, q, res, opts.Slot, existing)
	if err != nil {
		return nil, err
	}
	stem := ""
	if orig != nil {
		stem = orig.StemLatex
	} else if prev != nil && prev.StemLatex != "" {
		stem = prev.StemLatex
	} else if res.WrongExcerptLatex != nil {
		stem = *res.WrongExcerptLatex
	}
	analysis := ""
	if !opts.HideAnalysis && (orig == nil || !orig.SuppressAIAnalysis) {
		if orig != nil && orig.AnalysisLatex != "" {
			analysis = orig.AnalysisLatex
		} else if prev != nil && prev.AnalysisLatex != "" {
			analysis = prev.AnalysisLatex
		}
	}
	if hasUnverifiedAnalysisWarning(analysis, nil) {
		analysis = ""
	}
	figKey, figMode, figSvg := resolveMistakeFigure(orig, prev, opts.CroppedFigureKey, opts.RetiredFigures)
	var kps []string
	if orig != nil {
		kps = orig.KnowledgePoints
	}
	normText := papers.NormalizeLatexForSearch(stem, kps)
	textUnchanged := prev != nil && prev.NormalizedText == normText
	updateEmb, embedLit, embSpace := resolveMistakeEmbedding(ctx, q, opts.OwnerID, stem, normText, textUnchanged, prev)

	m := buildBaseMistakeRow(opts.OwnerID, res, paperQID, effQID, prev, opts.Now)
	m.AttemptCount = 1
	m.HistoryResultIds = mustJSON([]string{res.ID})
	m.StemLatex = stem
	m.StudentWrongLatex = res.StudentAnswerLatex
	m.AnalysisLatex = analysis
	m.FigureSvg = figSvg
	m.FigureImageKey = figKey
	m.FigureMode = figMode
	m.NormalizedText = normText
	m.EmbeddingSpace = embSpace
	saved, err := upsertMistakeRowTx(ctx, q, m, updateEmb, embedLit)
	if err != nil {
		return nil, err
	}
	return &saved, nil
}

func resolveMistakeFigure(
	orig *sourceQuestionInfo,
	prev *MistakeRow,
	croppedFigureKey *string,
	retiredFigures *[]string,
) (figKey *string, figMode string, figSvg *string) {
	figKind := "none"
	var safeOrigKey *string
	if orig != nil {
		figKind = orig.FigureKind
		figSvg = orig.FigureSvg
		safeOrigKey = figurepolicy.ReusableImageKey(figKind, orig.FigureImageKey)
	} else if prev != nil {
		figSvg = prev.FigureSvg
	}
	safeCropKey := figurepolicy.ReusableImageKey(figKind, croppedFigureKey)
	if orig != nil && (safeOrigKey != nil || orig.FigureSvg != nil || safeCropKey == nil) {
		figKey = safeOrigKey
		figMode = orig.FigureMode
		if figMode == "" {
			figMode = "auto"
		}
		if prev != nil && prev.FigureImageKey != nil && (figKey == nil || *prev.FigureImageKey != *figKey) && retiredFigures != nil {
			*retiredFigures = append(*retiredFigures, *prev.FigureImageKey)
		}
		return figKey, figMode, figSvg
	}
	if safeCropKey != nil && *safeCropKey != "" {
		if prev != nil && prev.FigureImageKey != nil && *prev.FigureImageKey != *safeCropKey && retiredFigures != nil {
			*retiredFigures = append(*retiredFigures, *prev.FigureImageKey)
		}
		return safeCropKey, "image", figSvg
	}
	if prev != nil {
		return prev.FigureImageKey, prev.FigureMode, figSvg
	}
	return nil, "auto", figSvg
}

func resolveMistakeEmbedding(
	ctx context.Context,
	q *sqlcgen.Queries,
	ownerID, stem, normText string,
	textUnchanged bool,
	prev *MistakeRow,
) (updateEmb bool, embedLit, embSpace string) {
	if textUnchanged && prev != nil {
		return false, "", prev.EmbeddingSpace
	}
	if shouldAutoLocalEmbedTx(ctx, q, ownerID) {
		src := normText
		if src == "" {
			src = stem
		}
		return true, papers.LocalTextEmbeddingVectorLiteral(src), localEmbeddingSpace
	}
	return true, "", ""
}

func buildBaseMistakeRow(
	ownerID string,
	res sqlcgen.QuestionResult,
	paperQID, effQID *string,
	prev *MistakeRow,
	nowTime time.Time,
) MistakeRow {
	m := MistakeRow{
		ID:               uuid.NewString(),
		OwnerID:          ownerID,
		QuestionResultID: &res.ID,
		PaperQuestionID:  paperQID,
		QuestionID:       effQID,
		Title:            "第 " + res.QuestionNo + " 题",
		FigureMode:       "auto",
		TopicIds:         []byte("[]"),
		Corrections:      []byte("[]"),
		SimilarItems:     []byte("[]"),
		CreatedAt:        nowTime,
		UpdatedAt:        nowTime,
	}
	if prev != nil {
		m.ID = prev.ID
		if prev.Title != "" {
			m.Title = prev.Title
		}
		if m.QuestionID == nil {
			m.QuestionID = prev.QuestionID
		}
		m.TopicIds = prev.TopicIds
		m.Favorite = prev.Favorite
		m.Mastered = prev.Mastered
		m.Corrections = prev.Corrections
		m.SimilarItems = prev.SimilarItems
		m.CreatedAt = prev.CreatedAt
	}
	return m
}

func mergeUniqueStringJSON(a, b []byte) []byte {
	s1 := parseStringSlice(a)
	s2 := parseStringSlice(b)
	seen := make(map[string]bool, len(s1)+len(s2))
	out := make([]string, 0, len(s1)+len(s2))
	for _, s := range append(s1, s2...) {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return mustJSON(out)
}

func mergeJSONArrays(a, b []byte) []byte {
	var arrA, arrB []json.RawMessage
	_ = json.Unmarshal(rawJSONOrEmptyArray(a), &arrA)
	_ = json.Unmarshal(rawJSONOrEmptyArray(b), &arrB)
	out := append(arrA, arrB...)
	if out == nil {
		out = []json.RawMessage{}
	}
	return mustJSON(out)
}
