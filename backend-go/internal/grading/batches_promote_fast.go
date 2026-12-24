package grading

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

func (s *Service) promoteFastTx(
	ctx context.Context,
	batchID, paperID, seedSubID string,
	req promotePaperReq,
	sources []SourceAsset,
	pageCount int,
) (map[string]any, []string, []string, error) {
	var retiredFigs, retiredCorrs []string
	res, err := withTransientRetry(ctx, func() (map[string]any, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return nil, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)

		liveBatch, err := qtx.LockBatchByID(ctx, batchID)
		if err != nil {
			return nil, errConflict("批次不存在")
		}
		oldDraftID := liveBatch.PaperID
		oldAutoDraftQIDs := make(map[string]bool)
		if oldDraftID != nil {
			op, pErr := qtx.LockPaperByID(ctx, *oldDraftID)
			if pErr == nil && !isAutoDraftPaper(&op) {
				return nil, errConflict("当前批次已关联结构化试卷，请勿重复固化")
			}
			for _, qid := range collectPaperQuestionIDsTx(ctx, qtx, []string{*oldDraftID}) {
				oldAutoDraftQIDs[qid] = true
			}
			if len(oldAutoDraftQIDs) > 0 {
				qids := make([]string, 0, len(oldAutoDraftQIDs))
				for qid := range oldAutoDraftQIDs {
					qids = append(qids, qid)
				}
				sort.Strings(qids)
				_, _ = qtx.LockQuestionsByIDs(ctx, qids)
			}
		}

		lockedSubs, err := qtx.LockSubmissionsByBatchID(ctx, liveBatch.ID)
		if err != nil {
			return nil, err
		}
		var liveSeed *sqlcgen.Submission
		rowsBySub := make(map[string][]sqlcgen.QuestionResult, len(lockedSubs))
		for i := range lockedSubs {
			if lockedSubs[i].ID == seedSubID {
				liveSeed = &lockedSubs[i]
			}
			qrs, err := qtx.LockQuestionResultsBySubmissionID(ctx, lockedSubs[i].ID)
			if err != nil {
				return nil, err
			}
			rowsBySub[lockedSubs[i].ID] = qrs
		}
		if liveSeed == nil || liveSeed.Status != "done" {
			return nil, errConflict("源答卷状态已变更，请刷新后重试")
		}
		isRet := buildReturnedStudentCheckerTx(ctx, qtx, liveBatch)
		oldQIDList := make([]string, 0, len(oldAutoDraftQIDs))
		for qid := range oldAutoDraftQIDs {
			oldQIDList = append(oldQIDList, qid)
		}
		if err := prelockBatchSyncUsersAndMistakesTx(ctx, qtx, liveBatch.OwnerID, lockedSubs, rowsBySub, isRet, oldQIDList); err != nil {
			return nil, err
		}

		ts := s.now()
		paperTitle := liveBatch.Title + " · 固化标准卷"
		if req.SourceKind == "draft" {
			paperTitle = liveBatch.Title + " · 草稿卷"
		}
		if req.Title != nil && strings.TrimSpace(*req.Title) != "" {
			paperTitle = strings.TrimSpace(*req.Title)
		}

		type draftQ struct {
			id, no, kind, stem, ans, analysis string
			maxScore                          float64
			rubric                            []RubricItem
		}
		var drafts []draftQ
		if req.FromDraft {
			ds := parseDraftStandard(liveBatch.DraftStandard)
			if ds == nil || ds.Status != "ready" || len(ds.Questions) == 0 {
				return nil, errConflict("批次草稿标准已变更或尚未就绪，请刷新后重试")
			}
			for _, dq := range ds.Questions {
				stem := strings.TrimSpace(dq.StemLatex)
				if stem == "" {
					stem = fmt.Sprintf("第 %s 题（从批次草稿标准固化，可在试卷校对台补全原题干）", dq.No)
				}
				rawIDs := make([]string, len(dq.Rubric))
				for i, rb := range dq.Rubric {
					rawIDs[i] = rb.ID
				}
				alloc := allocateUniqueIDs(rawIDs, "r-")
				rubric := make([]RubricItem, len(dq.Rubric))
				for i, rb := range dq.Rubric {
					rb.ID = alloc[i]
					rubric[i] = rb
				}
				drafts = append(drafts, draftQ{
					id: uuid.NewString(), no: dq.No, kind: dq.Kind, maxScore: dq.MaxScore,
					stem: stem, ans: dq.AnswerLatex, analysis: dq.AnalysisLatex, rubric: rubric,
				})
			}
		} else {
			seedRows := append([]sqlcgen.QuestionResult(nil), rowsBySub[liveSeed.ID]...)
			sort.Slice(seedRows, func(i, j int) bool {
				if seedRows[i].OrderIndex != seedRows[j].OrderIndex {
					return seedRows[i].OrderIndex < seedRows[j].OrderIndex
				}
				return naturalQuestionCompare(seedRows[i].QuestionNo, seedRows[j].QuestionNo) < 0
			})
			if len(seedRows) == 0 {
				return nil, errConflict("该答卷尚未生成题目结果，无法固化为标准试卷")
			}
			for _, r := range seedRows {
				stem := ""
				if r.WrongExcerptLatex != nil {
					stem = strings.TrimSpace(*r.WrongExcerptLatex)
				}
				if stem == "" {
					stem = fmt.Sprintf("第 %s 题（从「%s」批改结果固化，可在试卷校对台补全原题干）", r.QuestionNo, liveSeed.Label)
				}
				var rubric []RubricItem
				if !r.StepScoresOverridden {
					steps := parseStepScores(r.StepScores)
					rawIDs := make([]string, len(steps))
					for i, st := range steps {
						rawIDs[i] = st.StepID
					}
					alloc := allocateUniqueIDs(rawIDs, "r-")
					for i, st := range steps {
						rubric = append(rubric, RubricItem{ID: alloc[i], Step: st.Step, Points: st.MaxScore})
					}
				}
				if rubric == nil {
					rubric = []RubricItem{}
				}
				drafts = append(drafts, draftQ{
					id: uuid.NewString(), no: r.QuestionNo, kind: "written", maxScore: r.MaxScore,
					stem: stem, analysis: r.Comment, rubric: rubric,
				})
			}
		}

		progressText := "已从批改结果固化"
		if req.SourceKind == "draft" {
			progressText = "已存为待入库草稿卷"
		}
		paper, err := qtx.InsertPaper(ctx, sqlcgen.InsertPaperParams{
			ID: paperID, OwnerID: liveBatch.OwnerID, Title: paperTitle, Subject: req.Subject,
			SourceFiles: mustJSON(sources), AnswerFiles: []byte("[]"),
			PageCount: int32(pageCount), Status: "done", ProgressText: progressText,
			FullLatex: "", SourceKind: req.SourceKind, CreatedAt: ts, UpdatedAt: ts,
		})
		if err != nil {
			return nil, err
		}
		poolStatus := "verified"
		if req.SourceKind == "draft" {
			poolStatus = "candidate"
		}
		pqByNo := make(map[string]*sourceQuestionInfo, len(drafts))
		for idx, dq := range drafts {
			normText := papers.NormalizeLatexForSearch(dq.stem, nil)
			fp := papers.ComputeQuestionFingerprint(dq.kind, dq.stem, nil, nil, nil)
			if _, err := qtx.InsertQuestion(ctx, sqlcgen.InsertQuestionParams{
				ID: dq.id, OwnerID: liveBatch.OwnerID, PoolStatus: poolStatus, Subject: req.Subject,
				Kind: dq.kind, DefaultMaxScore: dq.maxScore, StemLatex: dq.stem,
				OptionsJson: []byte("[]"), StructuredOptions: []byte("[]"), OptionLayout: "auto",
				Parts: []byte("[]"), AnswerLatex: dq.ans, AnalysisLatex: dq.analysis,
				AnswerSource: "none", FigureKind: "none", FigureMode: "auto",
				KnowledgePoints: []byte("[]"), Rubric: mustJSON(dq.rubric),
				ContentFingerprint: fp, UsageCount: 1, NormalizedText: normText,
				EmbeddingSpace: "", CreatedAt: ts, UpdatedAt: ts,
			}); err != nil {
				return nil, err
			}
			if _, err := qtx.InsertPaperItem(ctx, sqlcgen.InsertPaperItemParams{
				ID: dq.id, PaperID: paperID, QuestionID: dq.id, OwnerID: liveBatch.OwnerID,
				OrderIndex: int32(idx), No: dq.no, MaxScore: dq.maxScore, CreatedAt: ts, UpdatedAt: ts,
			}); err != nil {
				return nil, err
			}
			qid := dq.id
			if _, err := qtx.InsertPaperQuestion(ctx, sqlcgen.InsertPaperQuestionParams{
				ID: dq.id, PaperID: paperID, OwnerID: liveBatch.OwnerID, QuestionID: &qid,
				OrderIndex: int32(idx), No: dq.no, Kind: dq.kind, MaxScore: dq.maxScore,
				StemLatex: dq.stem, OptionsJson: []byte("[]"), StructuredOptions: []byte("[]"),
				OptionLayout: "auto", Parts: []byte("[]"), AnswerLatex: dq.ans, AnalysisLatex: dq.analysis,
				AnswerSource: "none", FigureKind: "none", FigureMode: "auto",
				KnowledgePoints: []byte("[]"), Rubric: mustJSON(dq.rubric),
				NormalizedText: normText, EmbeddingSpace: "", CreatedAt: ts, UpdatedAt: ts,
			}); err != nil {
				return nil, err
			}
			pqByNo[normalizeQuestionNo(dq.no)] = &sourceQuestionInfo{
				ID: dq.id, PaperID: paperID, QuestionID: &qid, StemLatex: dq.stem,
				AnalysisLatex: dq.analysis, FigureMode: "auto", NormalizedText: normText, Rubric: dq.rubric,
			}
		}

		matched := 0
		for _, ls := range lockedSubs {
			if ls.AnswerSheetWarning != nil {
				_ = qtx.ClearSubmissionAnswerSheetWarning(ctx, sqlcgen.ClearSubmissionAnswerSheetWarningParams{
					ID: ls.ID, UpdatedAt: ts,
				})
			}
			subRet := isRet(ls)
			for _, row := range rowsBySub[ls.ID] {
				q := pqByNo[normalizeQuestionNo(row.QuestionNo)]
				next := row
				if q != nil {
					id := q.ID
					next.PaperQuestionID = &id
					next.QuestionID = q.QuestionID
					next.PaperItemID = &id
					matched++
				} else {
					next.PaperQuestionID = nil
					next.QuestionID = nil
					next.PaperItemID = nil
				}
				next.UpdatedAt = nextUpdatedAt(ts, row.UpdatedAt)
				savedRow, err := upsertQuestionResultTx(ctx, qtx, next)
				if err != nil {
					return nil, err
				}
				if _, err := syncMistakeTx(ctx, qtx, syncMistakeOpts{
					OwnerID: liveBatch.OwnerID, Result: savedRow, Slot: q,
					Now: ts, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
				}); err != nil {
					return nil, err
				}
				if subRet && ls.StudentID != nil {
					if _, err := syncMistakeTx(ctx, qtx, syncMistakeOpts{
						OwnerID: *ls.StudentID, Result: savedRow, Slot: q,
						HideAnalysis: !liveBatch.Published || !liveBatch.ShowAnswers,
						Now:          ts, RetiredFigures: &retiredFigs, RetiredCorrs: &retiredCorrs,
					}); err != nil {
						return nil, err
					}
				}
			}
		}

		nextDraft := liveBatch.DraftStandard
		if ds := parseDraftStandard(liveBatch.DraftStandard); ds != nil && (ds.Status == "solving" || ds.Status == "generating") {
			nextDraft = nil
		}
		updatedBatch, err := qtx.UpdateBatch(ctx, sqlcgen.UpdateBatchParams{
			ID: liveBatch.ID, Title: liveBatch.Title, PaperID: &paper.ID,
			ProviderID: liveBatch.ProviderID, PromptTemplateID: liveBatch.PromptTemplateID,
			HighRes: liveBatch.HighRes, SolveBeforeGrade: liveBatch.SolveBeforeGrade,
			RecheckMode: liveBatch.RecheckMode, Instructions: liveBatch.Instructions,
			Published: liveBatch.Published, ShowAnswers: liveBatch.ShowAnswers, DraftStandard: nextDraft,
		})
		if err != nil {
			return nil, err
		}
		if oldDraftID != nil {
			_ = cleanupOrphanedAutoDraftPaperTx(ctx, qtx, oldDraftID, liveBatch.ID, ts, &retiredFigs)
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return map[string]any{
			"paper":         toPaperView(paper),
			"questionCount": len(drafts),
			"batch":         toBatchView(updatedBatch, false),
			"matched":       matched,
		}, nil
	})
	return res, retiredFigs, retiredCorrs, err
}
