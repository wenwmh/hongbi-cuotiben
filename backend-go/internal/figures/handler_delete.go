package figures

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

func (s *Service) precheckDeletePaperQuestion(ctx context.Context, actor assets.Actor, paperID, pqID string) error {
	paper, err := s.q.GetPaperByID(ctx, paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, paper.OwnerID); err != nil {
		return err
	}
	if paper.Status != "done" {
		return assets.ErrConflict("试卷尚未完成")
	}
	existingPQ, err := s.q.GetPaperQuestionByID(ctx, pqID)
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("题目不存在")
		}
		return err
	}
	if existingPQ.PaperID != paper.ID {
		return assets.ErrNotFound("题目不存在")
	}
	return nil
}

func (s *Service) handleDeleteOptionFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	optKey, err := validateOptionKeyParam(chi.URLParam(r, "optionKey"))
	if err != nil {
		return err
	}
	paperID := chi.URLParam(r, "paperId")
	pqID := chi.URLParam(r, "qid")
	if err := s.precheckDeletePaperQuestion(r.Context(), actor, paperID, pqID); err != nil {
		return err
	}
	txRes, err := s.runFigureMutationTx(r.Context(), figureMutationReq{
		Mode:              modeClearOption,
		Actor:             actor,
		PaperID:           paperID,
		PaperQuestionID:   pqID,
		ExpectedUpdatedAt: strings.TrimSpace(r.URL.Query().Get("expectedUpdatedAt")),
		OptionKey:         optKey,
		PartID:            strings.TrimSpace(r.URL.Query().Get("partId")),
	})
	if err != nil {
		return err
	}
	if len(txRes.RetiredKeys) > 0 {
		s.cleanupRetiredKeys(txRes.RetiredKeys)
	}
	assets.WriteJSON(w, http.StatusOK, txRes.View)
	return nil
}

func (s *Service) handleDeletePaperQuestionStemFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	paperID := chi.URLParam(r, "paperId")
	pqID := chi.URLParam(r, "qid")
	if err := s.precheckDeletePaperQuestion(r.Context(), actor, paperID, pqID); err != nil {
		return err
	}
	txRes, err := s.runFigureMutationTx(r.Context(), figureMutationReq{
		Mode:              modeClearStem,
		Actor:             actor,
		PaperID:           paperID,
		PaperQuestionID:   pqID,
		ExpectedUpdatedAt: strings.TrimSpace(r.URL.Query().Get("expectedUpdatedAt")),
	})
	if err != nil {
		return err
	}
	if len(txRes.RetiredKeys) > 0 {
		s.cleanupRetiredKeys(txRes.RetiredKeys)
	}
	assets.WriteJSON(w, http.StatusOK, txRes.View)
	return nil
}
