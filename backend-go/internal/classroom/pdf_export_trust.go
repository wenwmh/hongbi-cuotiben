package classroom

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"sort"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools/pdfexport"
)

type pdfTrustState struct {
	unverifiedByResult map[string]bool
	digest             string
}

type pdfSourceDigestEntry struct {
	Kind              string `json:"kind"`
	ID                string `json:"id"`
	UpdatedAt         string `json:"updatedAt"`
	PoolStatus        string `json:"poolStatus"`
	AnswerSource      string `json:"answerSource"`
	HasAnswerConflict bool   `json:"hasAnswerConflict"`
	MathWitnessStatus string `json:"mathWitnessStatus"`
	IsPlaceholderStem bool   `json:"isPlaceholderStem"`
	Unverified        bool   `json:"unverified"`
}

func computePDFTrustStateTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	batchID string,
	results []sqlcgen.ListQuestionResultsBySubmissionRow,
) (pdfTrustState, error) {
	out := pdfTrustState{unverifiedByResult: make(map[string]bool, len(results))}
	batch, err := qtx.GetBatchByID(ctx, batchID)
	if err != nil {
		if db.IsNotFound(err) {
			out.digest = "nobatch"
			return out, nil
		}
		return pdfTrustState{}, err
	}

	batchHasFormal := false
	pqByID := make(map[string]sqlcgen.ListPaperQuestionsLiteByIDsRow)
	var poolQIDs []string
	var entries []pdfSourceDigestEntry
	if batch.PaperID != nil && *batch.PaperID != "" {
		if p, pErr := qtx.GetPaperByID(ctx, *batch.PaperID); pErr == nil {
			batchHasFormal = !isAutoDraftPaper(p.SourceKind, p.SourceFiles)
		}
		pqs, pErr := qtx.ListPaperQuestionsLiteByPaper(ctx, *batch.PaperID)
		if pErr != nil {
			return pdfTrustState{}, pErr
		}
		for _, pqRow := range pqs {
			pq := sqlcgen.ListPaperQuestionsLiteByIDsRow(pqRow)
			pqByID[pq.ID] = pq
			poolQIDs = append(poolQIDs, pq.QuestionID)
			entries = append(entries, pdfSourceDigestEntry{
				Kind: "slot", ID: pq.ID, UpdatedAt: formatTime(pq.QuestionUpdatedAt),
				PoolStatus: pq.PoolStatus, AnswerSource: pq.AnswerSource,
				HasAnswerConflict: pq.HasAnswerConflict, MathWitnessStatus: pq.MathWitnessStatus,
				IsPlaceholderStem: pq.IsPlaceholderStem, Unverified: isPaperSlotUnverified(&pq),
			})
		}
	}

	enriched, err := withHistoricalIDs(ctx, qtx, results)
	if err != nil {
		return pdfTrustState{}, err
	}
	for _, qr := range enriched {
		if qid := deref(qr.QuestionID); qid != "" {
			poolQIDs = append(poolQIDs, qid)
		}
	}
	poolByID := make(map[string]sqlcgen.ListPoolQuestionsLiteByIDsRow)
	if uq := uniqueStrings(poolQIDs); len(uq) > 0 {
		pRows, pErr := qtx.ListPoolQuestionsLiteByIDs(ctx, uq)
		if pErr != nil {
			return pdfTrustState{}, pErr
		}
		for _, pq := range pRows {
			if pq.OwnerID == batch.OwnerID {
				poolByID[pq.ID] = pq
				entries = append(entries, pdfSourceDigestEntry{
					Kind: "pool", ID: pq.ID, UpdatedAt: formatTime(pq.UpdatedAt),
					PoolStatus: pq.PoolStatus, AnswerSource: pq.AnswerSource,
					HasAnswerConflict: pq.HasAnswerConflict, MathWitnessStatus: pq.MathWitnessStatus,
					IsPlaceholderStem: pq.IsPlaceholderStem, Unverified: isPoolQuestionUnverified(&pq),
				})
			}
		}
	}

	draftByNo := make(map[string]draftStandardQ)
	ds := parseDraftStandard(batch.DraftStandard)
	dsReady := ds != nil && ds.Status == "ready"
	if ds != nil {
		for _, dq := range ds.Questions {
			draftByNo[normalizeQuestionNo(dq.No)] = dq
		}
	}

	for _, qr := range enriched {
		slotID := firstNonEmpty(deref(qr.PaperQuestionID), deref(qr.PaperItemID))
		var slotPtr *sqlcgen.ListPaperQuestionsLiteByIDsRow
		if pq, ok := pqByID[slotID]; ok {
			slotPtr = &pq
		}
		resQID := deref(qr.QuestionID)
		if resQID == "" && slotPtr != nil {
			resQID = slotPtr.QuestionID
		}
		pq := matchingSlot(qr.QuestionID, slotPtr)
		var poolQ *sqlcgen.ListPoolQuestionsLiteByIDsRow
		if pqPool, ok := poolByID[resQID]; ok && resQID != "" {
			poolQ = &pqPool
		}
		var dq *draftStandardQ
		if (pq == nil && slotID == "" && deref(qr.QuestionID) == "") || (!batchHasFormal && pq != nil) {
			if d, ok := draftByNo[normalizeQuestionNo(qr.QuestionNo)]; ok {
				dq = &d
			}
		}
		unverified := false
		if pq != nil && isPaperSlotUnverified(pq) {
			unverified = true
		}
		if poolQ != nil && isPoolQuestionUnverified(poolQ) {
			unverified = true
		}
		if dq != nil {
			if !dsReady || !dq.TeacherConfirmed || hasUnresolvedAnalysisTextWarning(dq.AnalysisLatex) {
				unverified = true
			}
		} else if pq == nil && poolQ == nil && ds != nil {
			unverified = true
		}
		if unverified {
			out.unverifiedByResult[qr.ID] = true
		}
	}

	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Kind != entries[j].Kind {
			return entries[i].Kind < entries[j].Kind
		}
		return entries[i].ID < entries[j].ID
	})
	draftSum := sha256.Sum256(batch.DraftStandard)
	payload := mustJSON(struct {
		PaperID   string                 `json:"paperId"`
		Formal    bool                   `json:"formal"`
		DraftHash string                 `json:"draftHash"`
		Sources   []pdfSourceDigestEntry `json:"sources"`
	}{
		PaperID:   deref(batch.PaperID),
		Formal:    batchHasFormal,
		DraftHash: hex.EncodeToString(draftSum[:]),
		Sources:   entries,
	})
	sum := sha256.Sum256(payload)
	out.digest = hex.EncodeToString(sum[:8])
	return out, nil
}

func studentPDFCachePrefix(subID, mode, trustDigest string) string {
	base := pdfexport.CachePrefix(subID, mode)
	if trustDigest == "" {
		return base + "s-"
	}
	return base + "s-" + trustDigest + "-"
}
