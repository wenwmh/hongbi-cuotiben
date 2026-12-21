package figures

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
)

var errLockOrderRetry = errors.New("lock order retry")

const maxLockOrderRetries = 5

type figureTxMode int

const (
	modeRecropStem figureTxMode = iota
	modeClearStem
	modeRecropOption
	modeClearOption
)

type figureMutationReq struct {
	Mode               figureTxMode
	Actor              assets.Actor
	PaperID            string
	PaperQuestionID    string
	ExpectedUpdatedAt  string
	ExpectPoolQuestion bool
	// Recrop fields
	PageNum      int
	PageWidthPx  int
	PageHeightPx int
	BBox         [4]float64
	CropMode     string
	CroppedBytes []byte
	NextKey      string
	// Option fields
	OptionKey       string
	PartID          string
	ClearStemFigure bool
}

type figureMutationResult struct {
	View        PaperQuestionView
	RetiredKeys []string
}

func pgTransientLockCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "40P01", "40001", "55P03":
			return pgErr.Code
		}
	}
	return ""
}

func (s *Service) runFigureMutationTx(ctx context.Context, req figureMutationReq) (*figureMutationResult, error) {
	for attempt := 0; attempt < maxLockOrderRetries; attempt++ {
		res, err := s.runFigureMutationTxOnce(ctx, req)
		if errors.Is(err, errLockOrderRetry) {
			continue
		}
		if code := pgTransientLockCode(err); code != "" {
			if attempt+1 < maxLockOrderRetries {
				delay := time.Duration(15*(attempt+1)) * time.Millisecond
				t := time.NewTimer(delay)
				select {
				case <-ctx.Done():
					t.Stop()
					return nil, ctx.Err()
				case <-t.C:
					continue
				}
			}
			if code == "55P03" {
				return nil, assets.ErrConflict("资源锁定超时，请稍后重试")
			}
		}
		return res, err
	}
	return nil, assets.ErrConflict("题目并发更新冲突，请刷新后重试")
}

func (s *Service) runFigureMutationTxOnce(ctx context.Context, req figureMutationReq) (*figureMutationResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	qtx := s.q.WithTx(tx)

	// 1. Pre-read to verify paper membership before locking any cross-tenant rows.
	prePQ, err := qtx.GetPaperQuestionByID(ctx, req.PaperQuestionID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil, assets.ErrNotFound("题目不存在")
		}
		return nil, err
	}
	if prePQ.PaperID != req.PaperID {
		return nil, assets.ErrNotFound("题目不存在")
	}
	if err := requireOwnerOrAdmin(req.Actor, prePQ.OwnerID); err != nil {
		return nil, err
	}
	preQID := derefTrim(prePQ.QuestionID)

	lockedPaperIDs := map[string]struct{}{req.PaperID: {}}
	if preQID != "" {
		linkedIDs, err := qtx.ListLinkedPaperIDsForQuestion(ctx, preQID)
		if err != nil {
			return nil, err
		}
		for _, pid := range linkedIDs {
			lockedPaperIDs[pid] = struct{}{}
		}
	}
	sortedPaperIDs := sortedKeys(lockedPaperIDs)

	var livePaper sqlcgen.LockPaperByIDRow
	var foundLivePaper bool
	lockedPapers := make(map[string]sqlcgen.LockPaperByIDRow, len(sortedPaperIDs))
	paperUpdatedAts := make([]time.Time, 0, len(sortedPaperIDs))
	for _, pid := range sortedPaperIDs {
		pRow, err := qtx.LockPaperByID(ctx, pid)
		if err != nil {
			if db.IsNotFound(err) {
				if pid == req.PaperID {
					return nil, assets.ErrNotFound("记录不存在")
				}
				continue
			}
			return nil, err
		}
		lockedPapers[pid] = pRow
		paperUpdatedAts = append(paperUpdatedAts, pRow.UpdatedAt)
		if pid == req.PaperID {
			livePaper = pRow
			foundLivePaper = true
		}
	}
	if !foundLivePaper {
		return nil, assets.ErrNotFound("记录不存在")
	}

	var livePoolQ *sqlcgen.LockQuestionByIDRow
	if preQID != "" {
		qRow, err := qtx.LockQuestionByID(ctx, preQID)
		if err != nil && !db.IsNotFound(err) {
			return nil, err
		}
		if err == nil {
			livePoolQ = &qRow
		}
	}

	// 2. Re-validate ownership, state, concurrent rebind, and optimistic lock under lock.
	if err := requireOwnerOrAdmin(req.Actor, livePaper.OwnerID); err != nil {
		return nil, err
	}
	if livePaper.Status != "done" {
		return nil, assets.ErrConflict("试卷尚未完成")
	}

	pqIDsToLock := map[string]struct{}{req.PaperQuestionID: {}}
	if preQID != "" {
		sibs, err := qtx.ListPaperQuestionsByQuestionID(ctx, &preQID)
		if err != nil {
			return nil, err
		}
		for _, sib := range sibs {
			if _, locked := lockedPaperIDs[sib.PaperID]; !locked {
				return nil, errLockOrderRetry
			}
			pqIDsToLock[sib.ID] = struct{}{}
		}
	}

	lockedPQs, err := qtx.LockPaperQuestionsByIDs(ctx, sortedKeys(pqIDsToLock))
	if err != nil {
		return nil, err
	}
	var livePQ *sqlcgen.LockPaperQuestionsByIDsRow
	for i := range lockedPQs {
		if lockedPQs[i].ID == req.PaperQuestionID {
			livePQ = &lockedPQs[i]
			break
		}
	}
	if livePQ == nil || livePQ.PaperID != livePaper.ID {
		return nil, assets.ErrNotFound("题目不存在")
	}
	if derefTrim(livePQ.QuestionID) != preQID {
		return nil, errLockOrderRetry
	}
	if preQID != "" && livePoolQ == nil {
		return nil, errLockOrderRetry
	}
	if req.ExpectPoolQuestion && livePoolQ != nil {
		if err := assertExpectedUpdatedAt(req.ExpectedUpdatedAt, livePoolQ.UpdatedAt); err != nil {
			return nil, err
		}
	} else {
		if err := assertExpectedUpdatedAt(req.ExpectedUpdatedAt, livePQ.UpdatedAt); err != nil {
			return nil, err
		}
	}

	// 3. Compute monotonic timestamp across all locked rows.
	allTimes := append([]time.Time{}, paperUpdatedAts...)
	if livePoolQ != nil {
		allTimes = append(allTimes, livePoolQ.UpdatedAt)
	}
	for _, pq := range lockedPQs {
		allTimes = append(allTimes, pq.UpdatedAt)
	}
	stamp := nextUpdatedAt(allTimes...)

	retiredSet := make(map[string]struct{})
	addRetired := func(k *string) {
		if k == nil {
			return
		}
		trimmed := strings.TrimSpace(*k)
		if trimmed != "" && trimmed != req.NextKey {
			retiredSet[trimmed] = struct{}{}
		}
	}

	// 4. Update authoritative pool question first (with recomputed content_fingerprint).
	if livePoolQ != nil {
		patch, err := buildEntityPatch(
			livePoolQ.Kind, livePoolQ.FigureKind, livePoolQ.DiagramSpec,
			livePoolQ.FigureSvg, livePoolQ.FigureTikz, livePoolQ.FigureCaption,
			livePoolQ.FigureImageKey, livePoolQ.FigureMode,
			livePoolQ.StructuredOptions, livePoolQ.OptionsJson,
			livePoolQ.OptionLayout, livePoolQ.Parts, req, addRetired,
		)
		if err != nil {
			return nil, err
		}
		fp := ComputeQuestionFingerprint(
			livePoolQ.Kind,
			livePoolQ.StemLatex,
			parseStructuredOptions(patch.structuredOptions),
			parseStringSlice(patch.optionsJSON),
			parseParts(patch.parts),
		)
		if err := qtx.UpdateQuestionFigureFields(ctx, sqlcgen.UpdateQuestionFigureFieldsParams{
			ID:                 livePoolQ.ID,
			FigureKind:         patch.figureKind,
			DiagramSpec:        patch.diagramSpec,
			FigureSvg:          patch.figureSvg,
			FigureTikz:         patch.figureTikz,
			FigureCaption:      patch.figureCaption,
			FigureImageKey:     patch.figureImageKey,
			FigureMode:         patch.figureMode,
			StructuredOptions:  patch.structuredOptions,
			OptionsJson:        patch.optionsJSON,
			OptionLayout:       patch.optionLayout,
			Parts:              patch.parts,
			ContentFingerprint: fp,
			UpdatedAt:          nextUpdatedAt(livePoolQ.UpdatedAt, stamp),
		}); err != nil {
			return nil, err
		}
	}

	// 5. Update all paper_questions in strict COLLATE "C" order.
	var updatedTargetPQ sqlcgen.UpdatePaperQuestionFigureFieldsRow
	affectedPapers := map[string]struct{}{livePaper.ID: {}}
	affectedPQIDs := make([]string, 0, len(lockedPQs))
	for _, pqRow := range lockedPQs {
		affectedPapers[pqRow.PaperID] = struct{}{}
		affectedPQIDs = append(affectedPQIDs, pqRow.ID)

		patch, err := buildEntityPatch(
			pqRow.Kind, pqRow.FigureKind, pqRow.DiagramSpec,
			pqRow.FigureSvg, pqRow.FigureTikz, pqRow.FigureCaption,
			pqRow.FigureImageKey, pqRow.FigureMode,
			pqRow.StructuredOptions, pqRow.OptionsJson,
			pqRow.OptionLayout, pqRow.Parts, req, addRetired,
		)
		if err != nil {
			return nil, err
		}
		savedRow, err := qtx.UpdatePaperQuestionFigureFields(ctx, sqlcgen.UpdatePaperQuestionFigureFieldsParams{
			ID:                pqRow.ID,
			FigureKind:        patch.figureKind,
			DiagramSpec:       patch.diagramSpec,
			FigureSvg:         patch.figureSvg,
			FigureTikz:        patch.figureTikz,
			FigureCaption:     patch.figureCaption,
			FigureImageKey:    patch.figureImageKey,
			FigureMode:        patch.figureMode,
			StructuredOptions: patch.structuredOptions,
			OptionsJson:       patch.optionsJSON,
			OptionLayout:      patch.optionLayout,
			Parts:             patch.parts,
			UpdatedAt:         nextUpdatedAt(pqRow.UpdatedAt, stamp),
		})
		if err != nil {
			return nil, err
		}
		if savedRow.ID == livePQ.ID {
			updatedTargetPQ = savedRow
		}
	}

	// 6. Re-render full_latex and update affected papers in sorted COLLATE "C" order.
	for _, pid := range sortedKeys(affectedPapers) {
		pRow, ok := lockedPapers[pid]
		if !ok {
			continue
		}
		paperQs, err := qtx.ListPaperQuestionsByPaperID(ctx, pid)
		if err != nil {
			return nil, err
		}
		fullLatex := RenderPaperFullLatex(pRow.Title, paperQs)
		if err := qtx.UpdatePaperFullLatexAndUpdatedAt(ctx, sqlcgen.UpdatePaperFullLatexAndUpdatedAtParams{
			ID:        pid,
			FullLatex: fullLatex,
			UpdatedAt: nextUpdatedAt(pRow.UpdatedAt, stamp),
		}); err != nil {
			return nil, err
		}
	}

	// 7. Lock and sync linked mistakes in COLLATE "C" order, protecting forked variants (linked-mistakes.ts).
	if err := syncLinkedMistakesTx(ctx, qtx, preQID, affectedPQIDs, req, stamp, addRetired); err != nil {
		return nil, err
	}

	// 8. Sync 0015 document_pages + spatial_regions + sibling pruning + quality audit.
	srView, qa, err := syncSpatialRegionsTx(ctx, qtx, livePaper.ID, updatedTargetPQ, lockedPQs, req, stamp)
	if err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	retired := make([]string, 0, len(retiredSet))
	for k := range retiredSet {
		retired = append(retired, k)
	}
	return &figureMutationResult{
		View:        toPaperQuestionView(updatedTargetPQ, srView, qa),
		RetiredKeys: retired,
	}, nil
}
