package classroom

import (
	"context"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
)

type studentMistakeQueryFilter struct {
	StudentID        string
	HasFavorite      bool
	Favorite         bool
	HasCorrected     bool
	Corrected        bool
	HasIDs           bool
	IDs              []string
	MistakeID        string
	QuestionResultID string
}

// queryStudentMistakes executes the 6-CTE SQL pushdown query for student mistakes with anti-leak rules.
func (s *Service) queryStudentMistakes(ctx context.Context, filter studentMistakeQueryFilter) ([]StudentMistakeView, error) {
	if filter.HasIDs && len(filter.IDs) == 0 {
		return []StudentMistakeView{}, nil
	}
	args := []any{filter.StudentID}
	param := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	where := []string{"m.owner_id = $1"}
	if filter.HasFavorite {
		where = append(where, "m.favorite = "+param(filter.Favorite))
	}
	if filter.HasCorrected {
		where = append(where, "((CASE WHEN jsonb_typeof(m.corrections) = 'array' THEN jsonb_array_length(m.corrections) ELSE 0 END) > 0) = "+param(filter.Corrected))
	}
	if filter.HasIDs {
		where = append(where, "m.id = ANY("+param(uniqueStrings(filter.IDs))+"::text[])")
	}
	if filter.MistakeID != "" {
		where = append(where, "m.id = "+param(filter.MistakeID))
	}
	if filter.QuestionResultID != "" {
		p := param(filter.QuestionResultID)
		where = append(where, "(m.question_result_id = "+p+" OR m.history_result_ids @> jsonb_build_array("+p+"::text))")
	}

	sqlStr := strings.Replace(studentMistakes6CTEBaseSQL, "__WHERE_CLAUSE__", strings.Join(where, " AND "), 1)
	rows, err := s.pool.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []StudentMistakeView{}
	for rows.Next() {
		var (
			id, title, stem, wrongLatex, baseAnal string
			figMode, optLayout, figKind, ansSrc   string
			qID, figSvg, sliceKey, liveStem       *string
			clsID, clsName, asgnID, asgnTitle     *string
			batchTitle, qrID, qNo                 *string
			attemptCnt                            int32
			qrPage                                *int32
			hasFigImg, canViewRes, hasSliceEv     bool
			fav, mast, showAnswers, hasSource     bool
			rawParts, rawOpts, rawStruct, rawCorr []byte
			qrUpdatedAt                           *time.Time
			createdAt, updatedAt                  time.Time
		)
		var orphaned, isUnverifiedAI bool
		var effKind, effAnswer string
		var effRubric, rawDraft []byte
		if err := rows.Scan(
			&id, &qID, &attemptCnt, &title, &stem, &liveStem, &wrongLatex,
			&baseAnal, &figSvg, &hasFigImg, &figMode,
			&rawParts, &rawOpts, &rawStruct, &optLayout, &figKind, &ansSrc,
			&canViewRes, &orphaned, &isUnverifiedAI, &effKind, &effAnswer, &effRubric, &rawDraft, &hasSliceEv, &sliceKey, &qrUpdatedAt,
			&fav, &mast, &rawCorr, &showAnswers, &hasSource,
			&clsID, &clsName, &asgnID, &asgnTitle, &batchTitle, &qrID, &qNo, &qrPage,
			&createdAt, &updatedAt,
		); err != nil {
			return nil, err
		}

		if hasUnresolvedAnalysisWarning(baseAnal, rawParts) {
			isUnverifiedAI = true
			baseAnal = ""
		}
		if !canViewRes && (hasSource || orphaned) {
			// Retain personal text and corrections, never refill from a revoked source.
			srcEmpty := []byte("[]")
			rawParts, rawOpts, rawStruct = srcEmpty, srcEmpty, srcEmpty
			qID, figSvg, hasFigImg, hasSource = nil, nil, false, false
			figKind, ansSrc, optLayout, figMode = "none", "none", "auto", "auto"
		}
		// Options and parts come from the live question. Use its stem from
		// this same read, even when the saved mistake text predates an edit.
		if canViewRes && liveStem != nil && stem != *liveStem && (len(rawParts) > 2 || len(rawOpts) > 2 || len(rawStruct) > 2) {
			stem, figSvg, hasFigImg, figMode = *liveStem, nil, false, "auto"
		}
		if !showAnswers || figurepolicy.VectorOnly(figKind) {
			hasFigImg = false
		}
		anal := ""
		if showAnswers && !isUnverifiedAI {
			anal = baseAnal
		}

		var sliceURL *string
		if showAnswers && canViewRes && hasSliceEv && qrID != nil && *qrID != "" {
			ver := deref(sliceKey)
			if ver == "" && qrUpdatedAt != nil {
				ver = formatTime(*qrUpdatedAt)
			}
			u := "/api/results/" + url.PathEscape(*qrID) + "/slice"
			if ver != "" {
				u += "?v=" + url.QueryEscape(ver)
			}
			sliceURL = &u
		}

		var src *StudentMistakeSource
		if hasSource && qrID != nil && *qrID != "" {
			aTitle := deref(batchTitle)
			if asgnTitle != nil {
				aTitle = *asgnTitle
			}
			var pageOut *int32
			if qrPage != nil && *qrPage >= 1 {
				pv := *qrPage
				pageOut = &pv
			}
			qidCopy := *qrID
			src = &StudentMistakeSource{
				ClassID: clsID, ClassName: deref(clsName), AssignmentID: asgnID,
				AssignmentTitle: aTitle, QuestionResultID: &qidCopy,
				QuestionNo: deref(qNo), Page: pageOut, ShowAnswers: showAnswers,
			}
		}

		maskOracle := shouldMaskStudentMistakeOracle(optLayout, rawOpts, rawStruct, rawParts, effKind, effAnswer, effRubric, qNo, rawDraft)
		corrs := parseCorrections(rawCorr)
		corrViews := make([]StudentCorrectionView, len(corrs))
		for i, c := range corrs {
			corrViews[i] = StudentCorrectionView{
				Index: i, CreatedAt: c.CreatedAt, Answer: c.Answer, Note: c.Note,
				HasImage: deref(c.ImageKey) != "", ImageMime: c.ImageMime,
				AiReview: sanitizeCorrectionAiReviewForStudent(c.AiReview, showAnswers, maskOracle),
			}
		}

		out = append(out, StudentMistakeView{
			StemSource: "current_mistake",
			ID:         id, QuestionID: qID, AttemptCount: max(int32(1), attemptCnt),
			Title: title, StemLatex: stem, StudentWrongLatex: wrongLatex,
			AnalysisLatex: anal, FigureSvg: figSvg, HasFigureImage: hasFigImg, FigureMode: figMode,
			Parts: withoutFigureKeys(sanitizePartsForStudent(rawParts, showAnswers && !isUnverifiedAI)), OptionsJson: nonEmptyJSONArray(rawOpts),
			StructuredOptions: withoutFigureKeys(rawStruct), OptionLayout: optLayout,
			FigureKind: figKind, AnswerSource: ansSrc, AnswerSliceURL: sliceURL,
			Favorite: fav, Mastered: mast, CorrectionCount: len(corrs), Corrected: len(corrs) > 0,
			Corrections: corrViews, Source: src,
			CreatedAt: formatTime(createdAt), UpdatedAt: formatTime(updatedAt),
		})
	}
	return out, rows.Err()
}
