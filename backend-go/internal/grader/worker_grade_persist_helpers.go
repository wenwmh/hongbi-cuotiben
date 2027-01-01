package grader

import (
	"context"
	"encoding/base64"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func formatRunPageSetToken(runID, procToken string) string {
	runID = strings.TrimSpace(runID)
	if runID != "" && validIDRe.MatchString(runID) && len(runID) <= 72 {
		suffix := procToken
		if len(suffix) > 8 {
			suffix = suffix[:8]
		}
		cand := "r-" + runID + "-" + suffix
		if validIDRe.MatchString(cand) {
			return cand
		}
	}
	return procToken
}

func (w *GradeSubmissionWorker) tryReuseRenderedPagesForRun(
	ctx context.Context,
	q *sqlcgen.Queries,
	subID, runID string,
	pageSetID *string,
	pageCount int32,
) ([]RenderedPageMeta, map[int]string, bool) {
	deps := w.Deps
	runID = strings.TrimSpace(runID)
	if deps == nil || deps.Store == nil || runID == "" || pageSetID == nil || pageCount <= 0 {
		return nil, nil, false
	}
	setID := strings.TrimSpace(*pageSetID)
	if !strings.HasPrefix(setID, "r-"+runID+"-") {
		return nil, nil, false
	}
	rows, err := q.ListDocumentPagesByOwnerSet(ctx, sqlcgen.ListDocumentPagesByOwnerSetParams{
		OwnerType: "submission", OwnerID: subID, PageSetID: setID,
	})
	if err != nil || len(rows) != int(pageCount) {
		return nil, nil, false
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].PageIndex < rows[j].PageIndex })
	rendered := make([]RenderedPageMeta, 0, len(rows))
	idByPage := make(map[int]string, len(rows))
	for idx, row := range rows {
		if int(row.PageIndex) != idx+1 || row.FullImageKey == "" || row.PreviewImageKey == "" {
			return nil, nil, false
		}
		fullBytes, ferr := deps.Store.Get(ctx, row.FullImageKey, maxRenderedSubPageBytes)
		if ferr != nil || len(fullBytes) == 0 {
			return nil, nil, false
		}
		prevBytes := fullBytes
		if row.PreviewImageKey != row.FullImageKey {
			if pb, perr := deps.Store.Get(ctx, row.PreviewImageKey, maxRenderedSubPageBytes); perr == nil && len(pb) > 0 {
				prevBytes = pb
			}
		}
		idByPage[int(row.PageIndex)] = row.ID
		rendered = append(rendered, RenderedPageMeta{
			PageIndex:       row.PageIndex,
			SourceFileIndex: row.SourceFileIndex,
			SourcePageNo:    row.SourcePageNo,
			WidthPx:         row.WidthPx,
			HeightPx:        row.HeightPx,
			RotationDeg:     row.RotationDeg,
			PDFMatrix:       row.PdfMatrix,
			FullImageKey:    row.FullImageKey,
			PreviewImageKey: row.PreviewImageKey,
			Base64Full:      base64.StdEncoding.EncodeToString(fullBytes),
			Base64Preview:   base64.StdEncoding.EncodeToString(prevBytes),
		})
	}
	return rendered, idByPage, true
}

func syncPersistedSubmissionMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	deps *WorkerDeps,
	ownerID string,
	prevResultIDs []string,
	syncQueue []deferredMistakeSync,
	autoLocalEmbed bool,
	resOut *persistGradeOutput,
) error {
	if len(prevResultIDs) > 0 {
		ms, merr := q.ListMistakesByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesByOwnerAndResultIDsParams{
			OwnerID: ownerID, Column2: prevResultIDs,
		})
		if merr != nil {
			return merr
		}
		var mids []string
		for _, m := range ms {
			mids = append(mids, m.ID)
		}
		sort.Strings(mids)
		for _, mid := range uniqueStrings(mids) {
			if _, lerr := q.LockMistakeByID(ctx, mid); lerr != nil && !db.IsNotFound(lerr) {
				return lerr
			}
		}
	}

	var mistakeIDsToIndex []string
	for _, item := range syncQueue {
		syncOut, serr := SyncMistakeTx(ctx, q, ownerID, item.upserted, item.slotPtr, autoLocalEmbed, item.croppedKey, false)
		if serr != nil {
			return serr
		}
		resOut.RetiredFigureKeys = append(resOut.RetiredFigureKeys, syncOut.RetiredFigureKeys...)
		resOut.RetiredCorrectionKeys = append(resOut.RetiredCorrectionKeys, syncOut.RetiredCorrectionKeys...)
		if item.croppedKey != nil && syncOut.FigureImageKey != nil && *syncOut.FigureImageKey == *item.croppedKey {
			resOut.UsedCroppedKeys[*item.croppedKey] = true
		}
		if syncOut.MistakeID != "" {
			mistakeIDsToIndex = append(mistakeIDsToIndex, syncOut.MistakeID)
		}
	}
	if len(mistakeIDsToIndex) > 0 && deps != nil && deps.RiverClient != nil {
		if _, ierr := deps.RiverClient.InsertTx(ctx, tx, queue.IndexVectorsArgs{
			MistakeIDs: uniqueStrings(mistakeIDsToIndex), OwnerID: ownerID,
		}, nil); ierr != nil {
			return ierr
		}
	}
	return nil
}
