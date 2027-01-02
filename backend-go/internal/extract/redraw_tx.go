package extract

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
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
		FigureKind: pre.FigureKind, QuestionID: pre.ID, UpdatedAt: pre.UpdatedAt,
	}, body)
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
		lockedPapers := make(map[string]sqlcgen.Paper, len(linkedPapers))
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

		if liveQ.ID != redrawn.QuestionID || !liveQ.UpdatedAt.Equal(redrawn.BasedOn) {
			return assets.ErrConflict("重绘期间原题已更新，请刷新后重新核对配图")
		}
		times = append(times, liveQ.UpdatedAt)
		stamp := nextMonotonicTime(times...)
		svg, tikz := redrawn.FigureSvg, redrawn.FigureTikz
		nextPoolStatus := resolveRedrawnPoolStatus(liveQ, redrawn, lockedPapers)
		updatedQ, err := qtx.UpdateQuestionRedrawFields(opCtx, sqlcgen.UpdateQuestionRedrawFieldsParams{
			ID: liveQ.ID, FigureSvg: &svg, FigureTikz: &tikz, DiagramSpec: redrawn.DiagramSpec,
			FigureKind: redrawn.FigureKind, FigureMode: "svg", UpdatedAt: stamp, PoolStatus: nextPoolStatus,
		})
		if err != nil {
			return err
		}
		if err := syncRedrawToPapersAndMistakesTx(opCtx, qtx, liveQ.ID, liveQ.OwnerID, lockedPapers, redrawn, stamp); err != nil {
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
	ownerID string,
	lockedPapers map[string]sqlcgen.Paper,
	redrawn *redrawnOutput,
	stamp time.Time,
) error {
	pqs, err := qtx.ListPaperQuestionsByQuestionID(ctx, qid)
	if err != nil {
		return err
	}
	pqIDs := make([]string, 0, len(pqs))
	pqSet := make(map[string]bool, len(pqs))
	for _, pq := range pqs {
		if _, ok := lockedPapers[pq.PaperID]; !ok {
			return errLockOrderRetry
		}
		pqIDs = append(pqIDs, pq.ID)
		pqSet[pq.ID] = true
	}
	sort.Strings(pqIDs)
	svg := redrawn.FigureSvg
	if len(pqIDs) > 0 {
		lockedPQs, err := qtx.LockPaperQuestionsByIDs(ctx, pqIDs)
		if err != nil {
			return err
		}
		for _, pq := range lockedPQs {
			if _, ok := lockedPapers[pq.PaperID]; !ok {
				return errLockOrderRetry
			}
			if err := qtx.TouchPaperItemUpdatedAt(ctx, sqlcgen.TouchPaperItemUpdatedAtParams{
				ID: pq.ID, UpdatedAt: stamp,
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
		if err := qtx.TouchPaperUpdatedAt(ctx, sqlcgen.TouchPaperUpdatedAtParams{
			ID: pid, UpdatedAt: stamp,
		}); err != nil {
			return err
		}
	}
	mistakes, err := qtx.LockLinkedMistakesByQuestionAndPQs(ctx, sqlcgen.LockLinkedMistakesByQuestionAndPQsParams{
		Column1: qid, Column2: pqIDs,
	})
	if err != nil {
		return err
	}
	for _, m := range mistakes {
		histID := derefTrim(m.ResultQuestionID)
		if histID == "" {
			histID = derefTrim(m.QuestionID)
		}
		if histID != "" {
			if histID != qid {
				continue
			}
		} else if !pqSet[derefTrim(m.PaperQuestionID)] {
			continue
		}
		if m.OwnerID != ownerID {
			if derefTrim(m.QuestionResultID) == "" || !m.HasBatch || !m.StudentInClass {
				continue
			}
			if m.HasAssignment {
				if !m.AssignmentReturned {
					continue
				}
			} else if m.BatchPublished == nil || !*m.BatchPublished {
				continue
			}
		}
		if err := qtx.UpdateMistakeRedrawFigure(ctx, sqlcgen.UpdateMistakeRedrawFigureParams{
			ID: m.ID, FigureSvg: &svg, FigureMode: "svg", UpdatedAt: nextMonotonicTime(stamp, m.UpdatedAt),
		}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) commitRedrawPaperQuestionTx(
	reqCtx, opCtx context.Context,
	actor assets.Actor,
	paperID, pqID string,
	redrawn *redrawnOutput,
) (sqlcgen.GetPaperQuestionByIDRow, error) {
	var updatedPQ sqlcgen.GetPaperQuestionByIDRow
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
		qid := prePQ.QuestionID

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
		lockedPapers := make(map[string]sqlcgen.Paper, len(paperSet))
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

		lq, lerr := qtx.LockQuestionByID(opCtx, qid)
		if lerr != nil {
			if db.IsNotFound(lerr) {
				return errLockOrderRetry
			}
			return lerr
		}
		if lq.ID != redrawn.QuestionID || !lq.UpdatedAt.Equal(redrawn.BasedOn) {
			return assets.ErrConflict("重绘期间原题已更新，请刷新后重新核对配图")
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

		lockedTarget, err := qtx.LockPaperQuestionsByIDs(opCtx, []string{pqID})
		if err != nil {
			return err
		}
		if len(lockedTarget) == 0 || lockedTarget[0].PaperID != livePaper.ID {
			return assets.ErrNotFound("题目不存在")
		}
		if lockedTarget[0].QuestionID != qid {
			return errLockOrderRetry
		}
		times = append(times, lockedTarget[0].UpdatedAt)
		stamp := nextMonotonicTime(times...)
		svg, tikz := redrawn.FigureSvg, redrawn.FigureTikz
		nextPoolStatus := resolveRedrawnPoolStatus(lq, redrawn, lockedPapers)

		if _, err := qtx.UpdateQuestionRedrawFields(opCtx, sqlcgen.UpdateQuestionRedrawFieldsParams{
			ID: qid, FigureSvg: &svg, FigureTikz: &tikz, DiagramSpec: redrawn.DiagramSpec,
			FigureKind: redrawn.FigureKind, FigureMode: "svg", UpdatedAt: stamp, PoolStatus: nextPoolStatus,
		}); err != nil {
			return err
		}
		if err := syncRedrawToPapersAndMistakesTx(opCtx, qtx, qid, lq.OwnerID, lockedPapers, redrawn, stamp); err != nil {
			return err
		}
		savedRow, err := qtx.GetPaperQuestionByID(opCtx, pqID)
		if err != nil {
			return err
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

func resolveRedrawnPoolStatus(
	liveQ sqlcgen.LockQuestionByIDRow,
	redrawn *redrawnOutput,
	lockedPapers map[string]sqlcgen.Paper,
) string {
	var opts []figures.StructuredOption
	if len(liveQ.StructuredOptions) > 0 {
		_ = json.Unmarshal(liveQ.StructuredOptions, &opts)
	}
	onlyDraft := len(lockedPapers) > 0
	for _, p := range lockedPapers {
		if p.SourceKind != "draft" {
			onlyDraft = false
			break
		}
	}
	svg, tikz := redrawn.FigureSvg, redrawn.FigureTikz
	specTrim := bytes.TrimSpace(redrawn.DiagramSpec)
	return figures.ResolvePoolStatusAfterFigureUpdate(figures.FigureStatusInput{
		CurrentPoolStatus: liveQ.PoolStatus,
		StemLatex:         liveQ.StemLatex,
		OptionLayout:      liveQ.OptionLayout,
		AnalysisLatex:     liveQ.AnalysisLatex,
		AnswerSource:      liveQ.AnswerSource,
		FigureKind:        redrawn.FigureKind,
		FigureImageKey:    liveQ.FigureImageKey,
		FigureSvg:         &svg,
		FigureTikz:        &tikz,
		HasDiagramSpec:    len(specTrim) > 0 && !bytes.Equal(specTrim, []byte("null")),
		StructuredOptions: opts,
		Parts:             decodePartsJSON(liveQ.Parts),
		OnlyDraftPapers:   onlyDraft,
	})
}
