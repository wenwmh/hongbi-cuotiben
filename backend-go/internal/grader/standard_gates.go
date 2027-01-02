package grader

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

func analysisHasConflictTag(analysis string, parts []StandardPartItem) bool {
	if strings.Contains(analysis, "冲突待核") {
		return true
	}
	for _, p := range parts {
		if strings.Contains(p.AnalysisLatex, "冲突待核") {
			return true
		}
	}
	return false
}

func analysisHasUnverifiedGeoTag(analysis string, parts []StandardPartItem) bool {
	hasTag := func(s string) bool {
		return strings.Contains(s, UnverifiedGeometryAnchorTag) || strings.Contains(s, "未经数值沙箱验证")
	}
	if hasTag(analysis) {
		return true
	}
	for _, p := range parts {
		if hasTag(p.AnalysisLatex) {
			return true
		}
	}
	return false
}

func isPlanarGeometryStandard(stem string, parts []StandardPartItem) bool {
	if IsPlanarGeometryStem(stem) {
		return true
	}
	for _, p := range parts {
		if IsPlanarGeometryStem(p.StemLatex) {
			return true
		}
	}
	return false
}

func partsHaveReferenceTruth(parts []StandardPartItem) bool {
	for _, p := range parts {
		if strings.TrimSpace(p.AnswerLatex) != "" || len(p.Rubric) > 0 {
			return true
		}
	}
	return false
}

func standardHasReferenceTruth(std *StandardItem) bool {
	if std == nil {
		return false
	}
	if strings.TrimSpace(std.AnswerLatex) != "" || len(std.Rubric) > 0 {
		return true
	}
	return partsHaveReferenceTruth(std.Parts)
}

func applyDraftStandardToFormalItem(item *StandardItem, dq DraftStandardQuestion) {
	hasDraftAns := strings.TrimSpace(dq.AnswerLatex) != ""
	hasDraftRubric := len(item.Rubric) == 0 && len(dq.Rubric) > 0 &&
		item.MaxScore > 0 && SameScore(rubricPointsSum(dq.Rubric), item.MaxScore)
	if !hasDraftAns && !hasDraftRubric {
		return
	}
	if hasDraftAns {
		item.AnswerLatex = dq.AnswerLatex
	}
	if strings.TrimSpace(item.AnalysisLatex) == "" && strings.TrimSpace(dq.AnalysisLatex) != "" {
		item.AnalysisLatex = dq.AnalysisLatex
	}
	if hasDraftRubric {
		item.Rubric = dq.Rubric
	}
	if isDraftQuestionTeacherConfirmed(dq) {
		item.AnswerSource = "teacher"
	} else {
		item.AnswerSource = "ai_generated"
	}
	if analysisHasConflictTag(dq.AnalysisLatex, nil) {
		item.HasConflict = true
	}
	if analysisHasUnverifiedGeoTag(dq.AnalysisLatex, nil) {
		item.UnverifiedGeometry = true
	}
}

func buildFormalStandardsWithDraft(pqs []sqlcgen.ListPaperQuestionsByPaperIDRow, ds *DraftStandard) []StandardItem {
	draftByNorm := make(map[string]DraftStandardQuestion)
	hasReadyDraft := ds != nil && ds.Status == "ready" && len(ds.Questions) > 0
	if hasReadyDraft {
		for _, dq := range ds.Questions {
			draftByNorm[NormalizeQuestionNo(dq.No)] = dq
		}
	}
	seenNorm := make(map[string]int, len(pqs))
	out := make([]StandardItem, 0, len(pqs))
	for _, pq := range pqs {
		var rubric []RubricItem
		_ = json.Unmarshal(pq.Rubric, &rubric)
		var parts []StandardPartItem
		_ = json.Unmarshal(pq.Parts, &parts)
		ansSrc := firstNonEmpty(strings.TrimSpace(pq.AnswerSource), "official")
		hasConflict := analysisHasConflictTag(pq.AnalysisLatex, parts)
		hasUnverifiedGeoTag := analysisHasUnverifiedGeoTag(pq.AnalysisLatex, parts)
		isGeoStem := isPlanarGeometryStandard(pq.StemLatex, parts)
		isUnverifiedAI := isUnverifiedAIQuestion("", ansSrc)
		item := StandardItem{
			PaperItemID: pq.ID, No: pq.No, Kind: pq.Kind, MaxScore: pq.MaxScore, StemLatex: pq.StemLatex,
			AnswerLatex: pq.AnswerLatex, AnalysisLatex: pq.AnalysisLatex, Rubric: rubric, Parts: parts,
			AnswerSource:       ansSrc,
			HasConflict:        hasConflict,
			UnverifiedGeometry: hasUnverifiedGeoTag || (isGeoStem && isUnverifiedAI),
		}
		normNo := NormalizeQuestionNo(pq.No)
		seenNorm[normNo]++
		if hasReadyDraft && !standardHasReferenceTruth(&item) {
			lookupKey := normNo
			if seenNorm[normNo] >= 2 {
				lookupKey = NormalizeQuestionNo(fmt.Sprintf("M%d-%s", seenNorm[normNo], normNo))
			}
			if dq, ok := draftByNorm[lookupKey]; ok {
				applyDraftStandardToFormalItem(&item, dq)
			}
		}
		out = append(out, item)
	}
	return out
}

func buildDraftOnlyStandards(ds *DraftStandard) []StandardItem {
	if ds == nil || ds.Status != "ready" || len(ds.Questions) == 0 {
		return nil
	}
	out := make([]StandardItem, 0, len(ds.Questions))
	for _, dq := range ds.Questions {
		ansSrc := "ai_generated"
		if isDraftQuestionTeacherConfirmed(dq) {
			ansSrc = "teacher"
		} else if src := strings.TrimSpace(dq.AnswerSource); src != "" && !strings.EqualFold(src, "teacher") {
			ansSrc = src
		}
		out = append(out, StandardItem{
			PaperItemID:        strings.TrimSpace(dq.SlotID),
			No:                 dq.No,
			Kind:               dq.Kind,
			MaxScore:           dq.MaxScore,
			StemLatex:          dq.StemLatex,
			AnswerLatex:        dq.AnswerLatex,
			AnalysisLatex:      dq.AnalysisLatex,
			Rubric:             dq.Rubric,
			AnswerSource:       ansSrc,
			HasConflict:        analysisHasConflictTag(dq.AnalysisLatex, nil),
			UnverifiedGeometry: analysisHasUnverifiedGeoTag(dq.AnalysisLatex, nil),
		})
	}
	return out
}

func formalPaperHasMissingTruthSlots(ctx context.Context, q *sqlcgen.Queries, paperID string) bool {
	if paperID == "" || q == nil || q.DB() == nil {
		return false
	}
	var missing bool
	err := q.DB().QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM paper_items pi
			JOIN questions q ON q.id = pi.question_id
			WHERE pi.paper_id = $1
			  AND coalesce(q.answer_source, 'none') IN ('none', '')
			  AND btrim(q.answer_latex) = ''
			  AND btrim(q.analysis_latex) = ''
			  AND (CASE WHEN jsonb_typeof(coalesce(pi.rubric_override, q.rubric)) = 'array'
			            THEN jsonb_array_length(coalesce(pi.rubric_override, q.rubric))
			            ELSE 0 END) = 0
			  AND NOT EXISTS (
			    SELECT 1
			    FROM jsonb_array_elements(
			      CASE WHEN jsonb_typeof(q.parts) = 'array' THEN q.parts ELSE '[]'::jsonb END
			    ) AS pt
			    WHERE btrim(coalesce(pt->>'answerLatex', '')) <> ''
			       OR (jsonb_typeof(pt->'rubric') = 'array' AND jsonb_array_length(pt->'rubric') > 0)
			  )
		)`, paperID).Scan(&missing)
	return err == nil && missing
}

func formalPaperSupersedesSolveAnchor(ctx context.Context, q *sqlcgen.Queries, paperID *string) bool {
	if !hasFormalPaperRead(ctx, q, paperID) {
		return false
	}
	return paperID == nil || !formalPaperHasMissingTruthSlots(ctx, q, *paperID)
}
