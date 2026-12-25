package extract

import (
	"context"
	"net/http"
	"sort"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	figsql "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
)

func (s *Service) handleRedrawPoolQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.requireTeacher(r)
	if err != nil {
		return err
	}
	body, err := decodeOptionalRedrawBody(w, r)
	if err != nil {
		return err
	}
	qid := chi.URLParam(r, "id")
	pre, err := s.q.GetQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("题目不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, pre.OwnerID); err != nil {
		return err
	}

	opCtx, cancel := context.WithTimeout(r.Context(), interactiveAITimeout)
	defer cancel()
	redrawn, err := s.runRedrawCore(r.Context(), opCtx, actor, redrawTarget{
		OwnerID: pre.OwnerID, StemLatex: pre.StemLatex, Parts: decodePartsJSON(pre.Parts),
		FigureKind: pre.FigureKind, FigureImageKey: pre.FigureImageKey,
	}, body, nil)
	if err != nil {
		return err
	}

	var savedQ sqlcgen.UpdateQuestionRedrawFieldsRow
	err = runTxWithLockRetry(r.Context(), opCtx, "AI 矢量重绘超时，请重试", func() error {
		tx, txErr := s.pool.BeginTx(opCtx, pgx.TxOptions{})
		if txErr != nil {
			return txErr
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		qtx := s.q.WithTx(tx)

		if err := assertNotAborted(r.Context(), opCtx, "AI 矢量重绘超时，请重试"); err != nil {
			return err
		}
		linkedPapers, err := qtx.ListLinkedPaperIDsForQuestion(opCtx, pre.ID)
		if err != nil {
			return err
		}
		lockedPapers := make(map[string]sqlcgen.LockPaperByIDRow, len(linkedPapers))
		var times []time.Time
		for _, pid := range linkedPapers {
			p, perr := qtx.LockPaperByID(opCtx, pid)
			if perr != nil {
				if db.IsNotFound(perr) {
					continue
				}
				return perr
			}
			lockedPapers[pid] = p
			times = append(times, p.UpdatedAt)
		}
		liveQ, err := qtx.LockQuestionByID(opCtx, pre.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return assets.ErrNotFound("题目不存在")
			}
			return err
		}
		if err := requireOwnerOrAdmin(actor, liveQ.OwnerID); err != nil {
			return err
		}
		// Re-verify linked papers under lock: if a new paper linked concurrently, retry to lock in order.
		recheckPapers, err := qtx.ListLinkedPaperIDsForQuestion(opCtx, liveQ.ID)
		if err != nil {
			return err
		}
		for _, pid := range recheckPapers {
			if _, ok := lockedPapers[pid]; !ok {
				return errLockOrderRetry
			}
		}

		times = append(times, liveQ.UpdatedAt)
		stamp := nextMonotonicTime(times...)
		svg, tikz := redrawn.FigureSvg, redrawn.FigureTikz
		updatedQ, err := qtx.UpdateQuestionRedrawFields(opCtx, sqlcgen.UpdateQuestionRedrawFieldsParams{
			ID: liveQ.ID, FigureSvg: &svg, FigureTikz: &tikz, DiagramSpec: redrawn.DiagramSpec,
			FigureKind: redrawn.FigureKind, FigureMode: "svg", UpdatedAt: stamp,
		})
		if err != nil {
			return err
		}
		if err := syncRedrawToPapersAndMistakesTx(opCtx, qtx, liveQ.ID, lockedPapers, redrawn, stamp); err != nil {
			return err
		}
		// CRITICAL: Final AbortSignal check immediately before COMMIT — zero dirty writes on cancel!
		if err := assertNotAborted(r.Context(), opCtx, "AI 矢量重绘超时，请重试"); err != nil {
			return err
		}
		if err := tx.Commit(opCtx); err != nil {
			return err
		}
		savedQ = updatedQ
		return nil
	})
	if err != nil {
		return err
	}
	assets.WriteJSON(w, http.StatusOK, poolQRowToView(savedQ))
	return nil
}

func syncRedrawToPapersAndMistakesTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	qid string,
	lockedPapers map[string]sqlcgen.LockPaperByIDRow,
	redrawn *redrawnOutput,
	stamp time.Time,
) error {
	pqs, err := qtx.ListPaperQuestionsByQuestionID(ctx, &qid)
	if err != nil {
		return err
	}
	pqIDs := make([]string, 0, len(pqs))
	for _, pq := range pqs {
		if _, ok := lockedPapers[pq.PaperID]; !ok {
			return errLockOrderRetry
		}
		pqIDs = append(pqIDs, pq.ID)
	}
	sort.Strings(pqIDs)
	svg, tikz := redrawn.FigureSvg, redrawn.FigureTikz
	if len(pqIDs) > 0 {
		lockedPQs, err := qtx.LockPaperQuestionsByIDs(ctx, pqIDs)
		if err != nil {
			return err
		}
		for _, pq := range lockedPQs {
			if _, ok := lockedPapers[pq.PaperID]; !ok {
				return errLockOrderRetry
			}
			if _, err := qtx.UpdatePaperQuestionRedrawFields(ctx, sqlcgen.UpdatePaperQuestionRedrawFieldsParams{
				ID: pq.ID, FigureSvg: &svg, FigureTikz: &tikz, DiagramSpec: redrawn.DiagramSpec,
				FigureKind: redrawn.FigureKind, FigureMode: "svg", UpdatedAt: stamp,
			}); err != nil {
				return err
			}
		}
	}
	paperIDs := make([]string, 0, len(lockedPapers))
	for pid := range lockedPapers {
		paperIDs = append(paperIDs, pid)
	}
	sort.Strings(paperIDs)
	for _, pid := range paperIDs {
		if err := rerenderPaperLatexTx(ctx, qtx, lockedPapers[pid], stamp); err != nil {
			return err
		}
	}
	qidPtr := qid
	mistakes, err := qtx.LockLinkedMistakesByQuestionAndPQs(ctx, sqlcgen.LockLinkedMistakesByQuestionAndPQsParams{
		QuestionID: &qidPtr, Column2: pqIDs,
	})
	if err != nil {
		return err
	}
	for _, m := range mistakes {
		if err := qtx.UpdateMistakeRedrawFigure(ctx, sqlcgen.UpdateMistakeRedrawFigureParams{
			ID: m.ID, FigureSvg: &svg, FigureMode: "svg", UpdatedAt: stamp,
		}); err != nil {
			return err
		}
	}
	return nil
}

func rerenderPaperLatexTx(ctx context.Context, qtx *sqlcgen.Queries, p sqlcgen.LockPaperByIDRow, stamp time.Time) error {
	qs, err := qtx.ListPaperQuestionsByPaperID(ctx, p.ID)
	if err != nil {
		return err
	}
	rows := make([]figsql.ListPaperQuestionsByPaperIDRow, len(qs))
	for i, q := range qs {
		rows[i] = figsql.ListPaperQuestionsByPaperIDRow{
			ID: q.ID, OrderIndex: q.OrderIndex, No: q.No, StemLatex: q.StemLatex,
			OptionsJson: q.OptionsJson, StructuredOptions: q.StructuredOptions,
			OptionLayout: q.OptionLayout, Parts: q.Parts, AnswerLatex: q.AnswerLatex,
			AnalysisLatex: q.AnalysisLatex, FigureTikz: q.FigureTikz, FigureCaption: q.FigureCaption,
		}
	}
	return qtx.UpdatePaperFullLatex(ctx, sqlcgen.UpdatePaperFullLatexParams{
		ID: p.ID, FullLatex: figures.RenderPaperFullLatex(p.Title, rows), UpdatedAt: stamp,
	})
}

func (s *Service) commitRedrawPaperQuestionTx(
	reqCtx, opCtx context.Context,
	actor assets.Actor,
	paperID, pqID string,
	redrawn *redrawnOutput,
) (sqlcgen.UpdatePaperQuestionRedrawFieldsRow, error) {
	var updatedPQ sqlcgen.UpdatePaperQuestionRedrawFieldsRow
	err := runTxWithLockRetry(reqCtx, opCtx, "AI 矢量重绘超时，请重试", func() error {
		tx, txErr := s.pool.BeginTx(opCtx, pgx.TxOptions{})
		if txErr != nil {
			return txErr
		}
		defer func() { _ = tx.Rollback(context.Background()) }()
		qtx := s.q.WithTx(tx)

		if err := assertNotAborted(reqCtx, opCtx, "AI 矢量重绘超时，请重试"); err != nil {
			return err
		}
		prePQ, err := qtx.GetPaperQuestionByID(opCtx, pqID)
		if err != nil {
			if db.IsNotFound(err) {
				return assets.ErrNotFound("题目不存在")
			}
			return err
		}
		if prePQ.PaperID != paperID {
			return assets.ErrNotFound("题目不存在")
		}
		qid := derefTrim(prePQ.QuestionID)

		paperSet := map[string]struct{}{paperID: {}}
		if qid != "" {
			linked, lerr := qtx.ListLinkedPaperIDsForQuestion(opCtx, qid)
			if lerr != nil {
				return lerr
			}
			for _, pid := range linked {
				paperSet[pid] = struct{}{}
			}
		}
		lockedPapers := make(map[string]sqlcgen.LockPaperByIDRow, len(paperSet))
		var times []time.Time
		for _, pid := range sortedSetKeys(paperSet) {
			lp, perr := qtx.LockPaperByID(opCtx, pid)
			if perr != nil {
				if db.IsNotFound(perr) {
					if pid == paperID {
						return assets.ErrNotFound("记录不存在")
					}
					continue
				}
				return perr
			}
			lockedPapers[pid] = lp
			times = append(times, lp.UpdatedAt)
		}
		livePaper := lockedPapers[paperID]
		if err := requireOwnerOrAdmin(actor, livePaper.OwnerID); err != nil {
			return err
		}
		if livePaper.Status != "done" {
			return assets.ErrConflict("试卷尚未完成")
		}

		if qid != "" {
			lq, lerr := qtx.LockQuestionByID(opCtx, qid)
			if lerr != nil {
				if db.IsNotFound(lerr) {
					return errLockOrderRetry
				}
				return lerr
			}
			times = append(times, lq.UpdatedAt)
			recheckLinked, rerr := qtx.ListLinkedPaperIDsForQuestion(opCtx, qid)
			if rerr != nil {
				return rerr
			}
			for _, pid := range recheckLinked {
				if _, ok := lockedPapers[pid]; !ok {
					return errLockOrderRetry
				}
			}
		}

		lockedTarget, err := qtx.LockPaperQuestionsByIDs(opCtx, []string{pqID})
		if err != nil {
			return err
		}
		if len(lockedTarget) == 0 || lockedTarget[0].PaperID != livePaper.ID {
			return assets.ErrNotFound("题目不存在")
		}
		if derefTrim(lockedTarget[0].QuestionID) != qid {
			return errLockOrderRetry
		}
		times = append(times, lockedTarget[0].UpdatedAt)
		stamp := nextMonotonicTime(times...)
		svg, tikz := redrawn.FigureSvg, redrawn.FigureTikz

		var savedRow sqlcgen.UpdatePaperQuestionRedrawFieldsRow
		if qid != "" {
			if _, err := qtx.UpdateQuestionRedrawFields(opCtx, sqlcgen.UpdateQuestionRedrawFieldsParams{
				ID: qid, FigureSvg: &svg, FigureTikz: &tikz, DiagramSpec: redrawn.DiagramSpec,
				FigureKind: redrawn.FigureKind, FigureMode: "svg", UpdatedAt: stamp,
			}); err != nil {
				return err
			}
			if err := syncRedrawToPapersAndMistakesTx(opCtx, qtx, qid, lockedPapers, redrawn, stamp); err != nil {
				return err
			}
			refreshed, err := qtx.GetPaperQuestionByID(opCtx, pqID)
			if err != nil {
				return err
			}
			savedRow = sqlcgen.UpdatePaperQuestionRedrawFieldsRow(refreshed)
		} else {
			saved, err := qtx.UpdatePaperQuestionRedrawFields(opCtx, sqlcgen.UpdatePaperQuestionRedrawFieldsParams{
				ID: pqID, FigureSvg: &svg, FigureTikz: &tikz, DiagramSpec: redrawn.DiagramSpec,
				FigureKind: redrawn.FigureKind, FigureMode: "svg", UpdatedAt: stamp,
			})
			if err != nil {
				return err
			}
			savedRow = saved
			if err := rerenderPaperLatexTx(opCtx, qtx, livePaper, stamp); err != nil {
				return err
			}
			emptyQ := ""
			mistakes, merr := qtx.LockLinkedMistakesByQuestionAndPQs(opCtx, sqlcgen.LockLinkedMistakesByQuestionAndPQsParams{
				QuestionID: &emptyQ, Column2: []string{pqID},
			})
			if merr != nil {
				return merr
			}
			for _, m := range mistakes {
				if err := qtx.UpdateMistakeRedrawFigure(opCtx, sqlcgen.UpdateMistakeRedrawFigureParams{
					ID: m.ID, FigureSvg: &svg, FigureMode: "svg", UpdatedAt: stamp,
				}); err != nil {
					return err
				}
			}
		}

		if err := assertNotAborted(reqCtx, opCtx, "AI 矢量重绘超时，请重试"); err != nil {
			return err
		}
		if err := tx.Commit(opCtx); err != nil {
			return err
		}
		updatedPQ = savedRow
		return nil
	})
	return updatedPQ, err
}
