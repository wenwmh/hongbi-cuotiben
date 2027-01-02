package papers

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
)

type promotePaperRequest struct {
	Title   *string `json:"title"`
	Subject *string `json:"subject"`
}

func (s *Service) handlePromotePaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	paperID, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req promotePaperRequest
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, 1<<20, &req); err != nil {
		return err
	}
	if req.Title != nil {
		t := strings.TrimSpace(*req.Title)
		if t == "" || len([]rune(t)) > 200 || strings.ContainsRune(t, 0) {
			return errBadRequest("数据校验失败")
		}
	}
	if req.Subject != nil && (len([]rune(*req.Subject)) > 200 || strings.ContainsRune(*req.Subject, 0)) {
		return errBadRequest("数据校验失败")
	}

	type promoteOutcome struct {
		paper    sqlcgen.Paper
		promoted int32
	}
	out, err := withLockOrderRetry(r.Context(), func() (promoteOutcome, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return promoteOutcome{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		live, err := qtx.LockPaperByID(r.Context(), paperID)
		if err != nil {
			if db.IsNotFound(err) {
				return promoteOutcome{}, errNotFound("记录不存在")
			}
			return promoteOutcome{}, err
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return promoteOutcome{}, err
		}
		if live.Status == "queued" || live.Status == "extracting" {
			return promoteOutcome{}, errConflict("试卷正在提取中，请等待完成后转正")
		}
		lockedQs, err := qtx.LockPaperReferencedQuestions(r.Context(), sqlcgen.LockPaperReferencedQuestionsParams{
			PaperID: live.ID,
			Column2: "",
		})
		if err != nil {
			return promoteOutcome{}, err
		}
		lockedItems, err := qtx.LockPaperItemsByPaper(r.Context(), sqlcgen.LockPaperItemsByPaperParams{
			PaperID: live.ID,
			Column2: "",
		})
		if err != nil {
			return promoteOutcome{}, err
		}
		if len(lockedItems) == 0 {
			return promoteOutcome{}, errConflict("试卷暂无题目，请先添加并审校题目后再转为正式试卷")
		}
		qByID := make(map[string]sqlcgen.LockPaperReferencedQuestionsRow, len(lockedQs))
		stamp := nextUpdatedAt(s.now(), live.UpdatedAt)
		for _, q := range lockedQs {
			qByID[q.ID] = q
			stamp = nextUpdatedAt(stamp, q.UpdatedAt)
		}
		sort.Slice(lockedItems, func(i, j int) bool {
			if lockedItems[i].OrderIndex != lockedItems[j].OrderIndex {
				return lockedItems[i].OrderIndex < lockedItems[j].OrderIndex
			}
			return lockedItems[i].ID < lockedItems[j].ID
		})
		var pendingNos []string
		seenPending := make(map[string]bool)
		for idx, it := range lockedItems {
			q, ok := qByID[it.QuestionID]
			if !ok {
				return promoteOutcome{}, errLockOrderRetry
			}
			stamp = nextUpdatedAt(stamp, it.UpdatedAt)
			if promoteQuestionBlocker(it.No, q) != "" {
				label := strings.TrimSpace(it.No)
				if label == "" {
					label = fmt.Sprintf("%d", idx+1)
				}
				if !seenPending[label] {
					seenPending[label] = true
					pendingNos = append(pendingNos, label)
				}
			}
		}
		if len(pendingNos) > 0 {
			return promoteOutcome{}, errConflict(fmt.Sprintf("以下题目尚未完成审校（第 %s 题），请先在试卷校对台确认参考答案与配图后再转正", strings.Join(pendingNos, "、")))
		}
		var promotedCount int32
		for _, q := range lockedQs {
			if q.OwnerID != live.OwnerID || q.PoolStatus != "candidate" {
				continue
			}
			n, err := qtx.PromoteValidatedQuestionByID(r.Context(), sqlcgen.PromoteValidatedQuestionByIDParams{
				ID:        q.ID,
				OwnerID:   live.OwnerID,
				UpdatedAt: stamp,
			})
			if err != nil {
				return promoteOutcome{}, err
			}
			promotedCount += int32(n)
		}
		title := live.Title
		if req.Title != nil {
			title = strings.TrimSpace(*req.Title)
		}
		subject := live.Subject
		if req.Subject != nil {
			subject = strings.TrimSpace(*req.Subject)
		}
		updated, err := qtx.UpdatePaperMeta(r.Context(), sqlcgen.UpdatePaperMetaParams{
			ID:               live.ID,
			Title:            title,
			Subject:          subject,
			SourceKind:       "library",
			PromptTemplateID: live.PromptTemplateID,
			UpdatedAt:        stamp,
		})
		if err != nil {
			return promoteOutcome{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return promoteOutcome{}, err
		}
		return promoteOutcome{paper: updated, promoted: promotedCount}, nil
	})
	if err != nil {
		return err
	}
	qs, _ := s.q.ListPaperQuestionsByPaperID(r.Context(), out.paper.ID)
	s.bridge.WriteJSON(w, http.StatusOK, map[string]any{
		"paper":                 toPaperView(out.paper, renderPaperFullLatex(out.paper.Title, qs)),
		"promotedQuestionCount": out.promoted,
	})
	return nil
}

func (s *Service) handleRunPaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	paperID, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	pre, err := s.readPaper(r.Context(), actor, paperID)
	if err != nil {
		return err
	}
	if err := checkCanRunPaper(pre); err != nil {
		return err
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}

	saved, err := withLockOrderRetry(r.Context(), func() (sqlcgen.Paper, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Paper{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Strict global lock order: batches -> papers -> questions -> assignments -> submissions -> paper_items
		live, batches, err := lockPaperBatchesTx(r.Context(), qtx, paperID)
		if err != nil {
			return sqlcgen.Paper{}, err
		}
		if err := checkOwner(actor, live.OwnerID); err != nil {
			return sqlcgen.Paper{}, err
		}
		if err := checkCanRunPaper(live); err != nil {
			return sqlcgen.Paper{}, err
		}
		if live.Status != "done" && live.Status != "failed" {
			return sqlcgen.Paper{}, errConflict("试卷正在处理中")
		}
		lockedQs, err := qtx.LockPaperReferencedQuestions(r.Context(), sqlcgen.LockPaperReferencedQuestionsParams{
			PaperID: live.ID,
			Column2: "",
		})
		if err != nil {
			return sqlcgen.Paper{}, err
		}
		if err := guardPaperRerunTx(r.Context(), tx, qtx, live, batches, lockedQs); err != nil {
			return sqlcgen.Paper{}, err
		}
		sRow, err := qtx.UpdatePaperForRun(r.Context(), sqlcgen.UpdatePaperForRunParams{
			ID:        live.ID,
			UpdatedAt: nextUpdatedAt(s.now(), live.UpdatedAt),
		})
		if err != nil {
			return sqlcgen.Paper{}, err
		}
		runID := uuid.NewString()
		if _, err := tx.Exec(r.Context(), `UPDATE papers SET extract_run_id = $2, extract_token = NULL WHERE id = $1`, sRow.ID, runID); err != nil {
			return sqlcgen.Paper{}, err
		}
		if err := s.enqueueExtractPaperTx(r.Context(), tx, sRow.ID, sRow.OwnerID, runID); err != nil {
			return sqlcgen.Paper{}, err
		}
		if err := publishPaperEventTx(r.Context(), tx, sRow); err != nil {
			return sqlcgen.Paper{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return sqlcgen.Paper{}, err
		}
		return sRow, nil
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, toPaperView(saved))
	return nil
}

func checkCanRunPaper(p sqlcgen.Paper) error {
	srcs := parseSourceAssets(p.SourceFiles)
	if len(srcs) == 0 {
		return errConflict("该试卷由 Word (.docx) 直接导入，无需视觉重提；如需更新请重新导入或直接编辑题目")
	}
	allWord := true
	for _, f := range srcs {
		if f.Mime != DocxMime {
			allWord = false
			break
		}
	}
	if allWord {
		return errConflict("该试卷由 Word (.docx) 直接导入，无需视觉重提；如需更新请重新导入或直接编辑题目")
	}
	return nil
}

type indexPaperRequest struct {
	All bool `json:"all"`
}

func (s *Service) handleIndexPaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	paperID, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	p, err := s.readPaper(r.Context(), actor, paperID)
	if err != nil {
		return err
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}
	if p.Status != "done" {
		return errConflict("提取尚未完成")
	}
	var req indexPaperRequest
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, 64<<10, &req); err != nil {
		return err
	}
	policy, err := agent.ResolveModelPolicy(r.Context(), s.pool, s.box, p.OwnerID)
	if err != nil {
		return errConflict("请先检查检索模型配置")
	}
	if policy.Mode == "off" {
		return errConflict("当前账号已关闭检索增强")
	}
	pqs, err := s.q.ListPaperQuestionsByPaperID(r.Context(), p.ID)
	if err != nil {
		return err
	}
	qids := []string{}
	for _, pq := range pqs {
		if pq.QuestionID != "" {
			if !req.All && pq.HasEmbedding && pq.EmbeddingSpace == policy.Space {
				continue
			}
			qids = append(qids, pq.QuestionID)
		}
	}
	qids = uniqueNonEmptySorted(qids)
	if qids == nil {
		qids = []string{}
	}

	if _, err := withLockOrderRetry(r.Context(), func() (struct{}, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return struct{}{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		if err := s.enqueueIndexVectorsWithOptsTx(r.Context(), tx, qids, p.ID, p.OwnerID, req.All); err != nil {
			return struct{}{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, nil
	}); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusAccepted, map[string]bool{"queued": true})
	return nil
}

func validatePromptTemplateTx(ctx context.Context, qtx *sqlcgen.Queries, ownerID, tplID string) error {
	if tpl, ok := prompts.GetBuiltinTemplate(tplID); ok {
		if tpl.Scope != prompts.ScopeExtractPaper {
			return errBadRequest("提取模板作用域不匹配")
		}
		return nil
	}
	tpl, err := qtx.LockPromptTemplateByID(ctx, tplID)
	if err != nil {
		if db.IsNotFound(err) {
			return errBadRequest("指定的提示词模板不存在")
		}
		return err
	}
	if tpl.OwnerID != ownerID {
		return errForbidden("没有权限")
	}
	if tpl.Scope != prompts.ScopeExtractPaper {
		return errBadRequest("提取模板作用域不匹配")
	}
	return nil
}

func (s *Service) autoLocalEmbedEnabled(ctx context.Context, ownerID string) bool {
	policy, err := agent.ResolveModelPolicy(ctx, s.pool, s.box, ownerID)
	return err == nil && policy.Space == agent.LocalEmbeddingSpace
}
