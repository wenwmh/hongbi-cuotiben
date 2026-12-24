package classroom

import (
	"context"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
)

func pruneCorrectAttemptTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	p syncMistakeParams,
	correctResultID string,
	locked []sqlcgen.GetMistakeLiteByIDRow,
) error {
	for _, target := range locked {
		curHist := extractMistakeHistory(target)
		if !containsStr(curHist, correctResultID) {
			continue
		}
		var rem []string
		for _, rid := range curHist {
			if rid != correctResultID {
				rem = append(rem, rid)
			}
		}
		aliveByID := make(map[string]sqlcgen.ListQuestionResultsByIDsRow)
		if len(rem) > 0 {
			rows, err := qtx.ListQuestionResultsByIDs(ctx, rem)
			if err != nil {
				return err
			}
			for _, r := range rows {
				if isWrongVerdict(r.Verdict) {
					aliveByID[r.ID] = r
				}
			}
		}
		var aliveHist []string
		for _, rid := range rem {
			if _, ok := aliveByID[rid]; ok {
				aliveHist = append(aliveHist, rid)
			}
		}
		if len(aliveHist) == 0 {
			if target.FigureImageKey != nil && *target.FigureImageKey != "" {
				*p.RetiredFigureKeys = append(*p.RetiredFigureKeys, *target.FigureImageKey)
			}
			for _, c := range parseCorrections(target.Corrections) {
				if c.ImageKey != nil && *c.ImageKey != "" {
					*p.RetiredCorrImgKeys = append(*p.RetiredCorrImgKeys, *c.ImageKey)
				}
			}
			if err := qtx.DeleteMistakeByID(ctx, target.ID); err != nil {
				return err
			}
			continue
		}

		fbQR := aliveByID[aliveHist[len(aliveHist)-1]]
		fbAnalysis := ""
		if fbSub, err := qtx.GetSubmissionByID(ctx, fbQR.SubmissionID); err == nil {
			if fbBatch, bErr := qtx.GetBatchByID(ctx, fbSub.BatchID); bErr == nil && fbBatch.Published && fbBatch.ShowAnswers {
				fbAsgns, _ := qtx.ListAssignmentsByBatchIDs(ctx, []string{fbBatch.ID})
				fbReturned := true
				if len(fbAsgns) > 0 {
					fbReturned = false
					asRows, _ := qtx.ListStudentAssignmentSubmissions(ctx, sqlcgen.ListStudentAssignmentSubmissionsParams{
						StudentID: p.StudentID,
						Column2:   []string{fbAsgns[0].ID},
					})
					for _, as := range asRows {
						if as.State == "returned" && deref(as.SubmissionID) == fbSub.ID {
							fbReturned = true
							break
						}
					}
				}
				if fbReturned {
					fbAnalysis = firstNonEmpty(target.AnalysisLatex, fbQR.Comment)
				}
			}
		}
		fbQRID := fbQR.ID
		if _, err := qtx.UpsertMistakeWithVector(ctx, sqlcgen.UpsertMistakeWithVectorParams{
			ID: target.ID, OwnerID: target.OwnerID, QuestionResultID: &fbQRID,
			PaperQuestionID: fbQR.PaperQuestionID, QuestionID: target.QuestionID, Title: target.Title,
			StemLatex: target.StemLatex, StudentWrongLatex: fbQR.StudentAnswerLatex, AnalysisLatex: fbAnalysis,
			FigureSvg: target.FigureSvg, FigureImageKey: target.FigureImageKey, FigureMode: target.FigureMode,
			TopicIds: target.TopicIds, Favorite: target.Favorite, Mastered: target.Mastered,
			Corrections: target.Corrections, SimilarItems: target.SimilarItems,
			AttemptCount: int32(len(aliveHist)), HistoryResultIds: mustJSON(aliveHist),
			NormalizedText: target.NormalizedText, Column21: "", EmbeddingSpace: target.EmbeddingSpace,
			CreatedAt: target.CreatedAt, UpdatedAt: p.Stamp, Column25: true,
		}); err != nil {
			return err
		}
	}
	return nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}
