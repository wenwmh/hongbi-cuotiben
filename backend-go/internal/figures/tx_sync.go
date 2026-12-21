package figures

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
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
	Mode              figureTxMode
	Actor             httpx.Actor
	PaperID           string
	PaperQuestionID   string
	ExpectedUpdatedAt string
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

func (s *Service) runFigureMutationTx(ctx context.Context, req figureMutationReq) (*figureMutationResult, error) {
	for attempt := 0; attempt < maxLockOrderRetries; attempt++ {
		res, err := s.runFigureMutationTxOnce(ctx, req)
		if errors.Is(err, errLockOrderRetry) {
			continue
		}
		return res, err
	}
	return nil, httpx.ErrConflict("题目并发更新冲突，请刷新后重试")
}

func (s *Service) runFigureMutationTxOnce(ctx context.Context, req figureMutationReq) (*figureMutationResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	qtx := s.q.WithTx(tx)

	// 1. Pre-read to discover linked question_id and lock papers + question in strict COLLATE "C" order
	prePQ, err := qtx.GetPaperQuestionByID(ctx, req.PaperQuestionID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil, httpx.ErrNotFound("题目不存在")
		}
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
	paperUpdatedAts := make([]time.Time, 0, len(sortedPaperIDs))
	for _, pid := range sortedPaperIDs {
		pRow, err := qtx.LockPaperByID(ctx, pid)
		if err != nil {
			if db.IsNotFound(err) {
				if pid == req.PaperID {
					return nil, httpx.ErrNotFound("记录不存在")
				}
				continue
			}
			return nil, err
		}
		paperUpdatedAts = append(paperUpdatedAts, pRow.UpdatedAt)
		if pid == req.PaperID {
			livePaper = pRow
			foundLivePaper = true
		}
	}
	if !foundLivePaper {
		return nil, httpx.ErrNotFound("记录不存在")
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

	// 2. Re-validate ownership, state, concurrent rebind, and optimistic lock under lock
	if err := requireOwnerOrAdmin(req.Actor, livePaper.OwnerID); err != nil {
		return nil, err
	}
	if livePaper.Status != "done" {
		return nil, httpx.ErrConflict("试卷尚未完成")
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
		return nil, httpx.ErrNotFound("题目不存在")
	}
	if derefTrim(livePQ.QuestionID) != preQID {
		return nil, errLockOrderRetry
	}
	if preQID != "" && livePoolQ == nil {
		return nil, errLockOrderRetry
	}
	if err := assertExpectedUpdatedAt(req.ExpectedUpdatedAt, livePQ.UpdatedAt); err != nil {
		return nil, err
	}

	// 3. Compute monotonic timestamp across all locked rows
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

	// 4. Update authoritative pool question first (already locked)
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
		if err := qtx.UpdateQuestionFigureFields(ctx, sqlcgen.UpdateQuestionFigureFieldsParams{
			ID:                livePoolQ.ID,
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
			UpdatedAt:         nextUpdatedAt(livePoolQ.UpdatedAt, stamp),
		}); err != nil {
			return nil, err
		}
	}

	// 5. Update all paper_questions in strict COLLATE "C" order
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

	// 6. Touch affected papers in sorted COLLATE "C" order
	for _, pid := range sortedKeys(affectedPapers) {
		if err := qtx.TouchPaperUpdatedAt(ctx, sqlcgen.TouchPaperUpdatedAtParams{
			ID:        pid,
			UpdatedAt: stamp,
		}); err != nil {
			return nil, err
		}
	}

	// 7. Lock and sync linked mistakes in COLLATE "C" order, respecting forked variants
	linkedMistakes, err := qtx.LockLinkedMistakes(ctx, sqlcgen.LockLinkedMistakesParams{
		Column1: preQID,
		Column2: affectedPQIDs,
	})
	if err != nil {
		return nil, err
	}
	for _, m := range linkedMistakes {
		// Never overwrite a mistake belonging to a forked question variant
		if preQID != "" && m.ResultQuestionID != nil && *m.ResultQuestionID != "" && *m.ResultQuestionID != preQID {
			continue
		}
		mStamp := nextUpdatedAt(m.UpdatedAt, stamp)
		switch {
		case req.Mode == modeRecropStem:
			addRetired(m.FigureImageKey)
			nextKey := req.NextKey
			if err := qtx.UpdateMistakeFigureFields(ctx, sqlcgen.UpdateMistakeFigureFieldsParams{
				ID:             m.ID,
				Column2:        preQID,
				FigureImageKey: &nextKey,
				FigureSvg:      nil,
				FigureMode:     "image",
				UpdatedAt:      mStamp,
			}); err != nil {
				return nil, err
			}
		case req.Mode == modeClearStem || (req.Mode == modeRecropOption && req.ClearStemFigure):
			addRetired(m.FigureImageKey)
			if err := qtx.UpdateMistakeFigureFields(ctx, sqlcgen.UpdateMistakeFigureFieldsParams{
				ID:             m.ID,
				Column2:        preQID,
				FigureImageKey: nil,
				FigureSvg:      nil,
				FigureMode:     "auto",
				UpdatedAt:      mStamp,
			}); err != nil {
				return nil, err
			}
		default:
			if err := qtx.TouchMistakeUpdatedAt(ctx, sqlcgen.TouchMistakeUpdatedAtParams{
				ID:        m.ID,
				Column2:   preQID,
				UpdatedAt: mStamp,
			}); err != nil {
				return nil, err
			}
		}
	}

	// 8. Sync 0015 document_pages + spatial_regions + deterministic quality audit
	srView, qa, err := syncSpatialRegionsTx(ctx, qtx, livePaper.ID, updatedTargetPQ, req, stamp)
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
