package grading

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func (s *Service) promoteExtractWithAiTx(
	ctx context.Context,
	batchID, paperID string,
	req promotePaperReq,
	sources []SourceAsset,
	pageCount int,
	hasOverrideFiles bool,
) (map[string]any, []string, error) {
	var retiredFigs []string
	res, err := withTransientRetry(ctx, func() (map[string]any, error) {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			return nil, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.q.WithTx(tx)

		// Global 12-table lock order: batches -> papers -> questions -> submissions -> question_results -> paper_items -> users -> mistakes
		liveBatch, err := qtx.LockBatchByID(ctx, batchID)
		if err != nil {
			return nil, errConflict("批次不存在")
		}
		if err := checkBatchNotPublishedOrReturnedTx(
			ctx, tx, liveBatch,
			"当前批次已发布成绩，请先撤回成绩发布后再固化试卷",
			"在线作业已有已发还答卷，无法固化替换试卷",
		); err != nil {
			return nil, err
		}
		oldDraftID := liveBatch.PaperID
		oldAutoDraftIncompleteQIDs := make(map[string]bool)
		oldAutoDraftPqIDs := make(map[string]bool)
		if oldDraftID != nil {
			op, pErr := qtx.LockPaperByID(ctx, *oldDraftID)
			if pErr == nil {
				if !isAutoDraftPaper(&op) {
					return nil, errConflict("当前批次已关联结构化试卷，请勿重复固化")
				}
				oldItems, err := qtx.ListPaperItemsByPaperID(ctx, *oldDraftID)
				if err != nil {
					return nil, err
				}
				oldPQs, err := qtx.ListPaperQuestionsByPaperID(ctx, *oldDraftID)
				if err != nil {
					return nil, err
				}
				qidSet := make(map[string]bool)
				for _, it := range oldItems {
					if it.QuestionID != "" {
						qidSet[it.QuestionID] = true
					}
				}
				for _, pq := range oldPQs {
					oldAutoDraftPqIDs[pq.ID] = true
					if pq.QuestionID != "" {
						qidSet[pq.QuestionID] = true
					}
				}
				if len(qidSet) > 0 {
					qids := make([]string, 0, len(qidSet))
					for qid := range qidSet {
						qids = append(qids, qid)
					}
					sort.Strings(qids)
					lockedQs, err := qtx.LockQuestionsByIDs(ctx, qids)
					if err != nil {
						return nil, err
					}
					for _, lq := range lockedQs {
						if lq.PoolStatus == "incomplete" {
							oldAutoDraftIncompleteQIDs[lq.ID] = true
						}
					}
				}
			}
		}

		ts := s.now()
		if oldDraftID != nil {
			var batchRows []sqlcgen.QuestionResult
			userSet := map[string]bool{liveBatch.OwnerID: true}
			if len(oldAutoDraftIncompleteQIDs) > 0 || len(oldAutoDraftPqIDs) > 0 {
				lockedSubs, err := qtx.LockSubmissionsByBatchID(ctx, liveBatch.ID)
				if err != nil {
					return nil, err
				}
				for _, ls := range lockedSubs {
					if ls.StudentID != nil && *ls.StudentID != "" {
						userSet[*ls.StudentID] = true
					}
					qrs, err := qtx.LockQuestionResultsBySubmissionID(ctx, ls.ID)
					if err != nil {
						return nil, err
					}
					batchRows = append(batchRows, qrs...)
				}
			}
			// Lock paper_items BEFORE users -> mistakes
			if _, err := qtx.LockPaperItemsByPaperID(ctx, *oldDraftID); err != nil {
				return nil, err
			}
			if len(oldAutoDraftIncompleteQIDs) > 0 || len(oldAutoDraftPqIDs) > 0 {
				userIDs := make([]string, 0, len(userSet))
				for uid := range userSet {
					userIDs = append(userIDs, uid)
				}
				sort.Strings(userIDs)
				if _, err := qtx.LockUsersByIDs(ctx, userIDs); err != nil {
					return nil, err
				}
				mIDSet := make(map[string]bool)
				if len(batchRows) > 0 {
					resIDs := make([]string, len(batchRows))
					for i, r := range batchRows {
						resIDs[i] = r.ID
					}
					ms, err := qtx.ListMistakesByResultIDs(ctx, resIDs)
					if err != nil {
						return nil, err
					}
					for _, m := range ms {
						mIDSet[m.ID] = true
					}
				}
				if len(oldAutoDraftIncompleteQIDs) > 0 {
					incQIDs := make([]string, 0, len(oldAutoDraftIncompleteQIDs))
					for qid := range oldAutoDraftIncompleteQIDs {
						incQIDs = append(incQIDs, qid)
					}
					ms, err := qtx.ListMistakesByQuestionIDs(ctx, incQIDs)
					if err != nil {
						return nil, err
					}
					for _, m := range ms {
						mIDSet[m.ID] = true
					}
				}
				var lockedMistakes []MistakeRow
				if len(mIDSet) > 0 {
					mIDs := make([]string, 0, len(mIDSet))
					for mid := range mIDSet {
						mIDs = append(mIDs, mid)
					}
					sort.Strings(mIDs)
					raw, err := qtx.LockMistakesByIDs(ctx, mIDs)
					if err != nil {
						return nil, err
					}
					lockedMistakes = mistakeSliceFromAny(raw)
				}
				for _, row := range batchRows {
					clearPQ := row.PaperQuestionID != nil && oldAutoDraftPqIDs[*row.PaperQuestionID]
					clearItem := row.PaperItemID != nil && oldAutoDraftPqIDs[*row.PaperItemID]
					clearQID := row.QuestionID != nil && oldAutoDraftIncompleteQIDs[*row.QuestionID]
					if clearPQ || clearItem || clearQID {
						next := row
						if clearPQ {
							next.PaperQuestionID = nil
						}
						if clearItem {
							next.PaperItemID = nil
						}
						if clearQID {
							next.QuestionID = nil
						}
						next.UpdatedAt = nextUpdatedAt(ts, row.UpdatedAt)
						if _, err := upsertQuestionResultTx(ctx, qtx, next); err != nil {
							return nil, err
						}
					}
				}
				for _, m := range lockedMistakes {
					clearPQ := m.PaperQuestionID != nil && oldAutoDraftPqIDs[*m.PaperQuestionID]
					clearQID := m.QuestionID != nil && oldAutoDraftIncompleteQIDs[*m.QuestionID]
					if clearPQ || clearQID {
						if clearPQ {
							m.PaperQuestionID = nil
						}
						if clearQID {
							m.QuestionID = nil
						}
						m.UpdatedAt = ts
						if _, err := upsertMistakeRowTx(ctx, qtx, m, false, ""); err != nil {
							return nil, err
						}
					}
				}
			}
		}

		paperTitle := liveBatch.Title
		if req.Title != nil && strings.TrimSpace(*req.Title) != "" {
			paperTitle = strings.TrimSpace(*req.Title)
		}
		progressText := "等待高保真提取"
		if hasOverrideFiles {
			progressText = "已上传空白原卷，等待高保真提取"
		}
		paper, err := qtx.InsertPaper(ctx, sqlcgen.InsertPaperParams{
			ID: paperID, OwnerID: liveBatch.OwnerID, Title: paperTitle, Subject: req.Subject,
			SourceFiles: mustJSON(sources), AnswerFiles: []byte("[]"),
			PageCount: int32(pageCount), Status: "queued", ProgressText: progressText,
			SourceKind: req.SourceKind, CreatedAt: ts, UpdatedAt: ts,
		})
		if err != nil {
			return nil, err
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
			if err := cleanupOrphanedAutoDraftPaperTx(ctx, qtx, oldDraftID, liveBatch.ID, ts, &retiredFigs); err != nil {
				return nil, err
			}
		}
		runID := uuid.NewString()
		if _, err := tx.Exec(ctx, `UPDATE papers SET extract_run_id = $2, extract_token = NULL WHERE id = $1`, paper.ID, runID); err != nil {
			return nil, err
		}
		if err := s.enqueueExtractPaperTx(ctx, tx, paper.ID, paper.OwnerID, runID); err != nil {
			return nil, err
		}
		if err := publishPaperEventTx(ctx, tx, paper); err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return map[string]any{
			"paper":         toPaperView(paper, ""),
			"questionCount": 0,
			"batch":         toBatchView(updatedBatch, false),
			"matched":       0,
		}, nil
	})
	return res, retiredFigs, err
}

type promotedPaperLatexItem struct {
	No            string
	StemLatex     string
	AnswerLatex   string
	AnalysisLatex string
}

func renderPromotedPaperFullLatex(title string, qs []promotedPaperLatexItem) string {
	esc := func(s string) string {
		return strings.NewReplacer(
			`\`, `\textbackslash{}`, `{`, `\{`, `}`, `\}`, `#`, `\#`,
			`$`, `\$`, `%`, `\%`, `&`, `\&`, `_`, `\_`, `^`, `\^{}`, `~`, `\~{}`,
		).Replace(s)
	}
	body := make([]string, 0, len(qs))
	answers := make([]string, 0, len(qs))
	for _, q := range qs {
		body = append(body, strings.TrimRight(fmt.Sprintf(`\paragraph{%s} %s`, esc(q.No), strings.TrimSpace(q.StemLatex)), " \t"))
		ans := strings.TrimSpace(q.AnswerLatex)
		ana := strings.TrimSpace(q.AnalysisLatex)
		if ans == "" && ana == "" {
			continue
		}
		heading := strings.TrimSpace(q.No)
		if heading == "" {
			heading = "题目"
		} else if !strings.HasPrefix(heading, "第") {
			heading = "第 " + heading + " 题"
		}
		var parts []string
		if ans != "" {
			parts = append(parts, `\textbf{答案：}`+ans)
		}
		if ana != "" {
			parts = append(parts, `\textbf{解析：}`+ana)
		}
		answers = append(answers, fmt.Sprintf(`\paragraph{%s} %s`, esc(heading), strings.Join(parts, ` \par `)))
	}
	var out strings.Builder
	out.WriteString(fmt.Sprintf("\\section*{%s}\n\n", esc(strings.TrimSpace(title))))
	out.WriteString(strings.Join(body, "\n\n"))
	if len(answers) > 0 {
		out.WriteString("\n\n\\section*{参考答案与解析}\n\n")
		out.WriteString(strings.Join(answers, "\n\n"))
	}
	return strings.TrimSpace(out.String())
}
