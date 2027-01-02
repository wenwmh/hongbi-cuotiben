package grading

import (
	"context"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type autoClaimStudentsReq struct {
	CreateMissing bool `json:"createMissing"`
}

type autoClaimStudentsResp struct {
	Matched int `json:"matched"`
	Created int `json:"created"`
	Skipped int `json:"skipped"`
}

func (s *Service) handleAutoClaimStudents(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	bid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req autoClaimStudentsReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	ctx := r.Context()
	b, err := s.readBatch(ctx, actor, bid)
	if err != nil {
		return err
	}
	if b.ClassID == nil {
		return errConflict("请先在批次设置中关联班级")
	}

	var preHashes []string
	if req.CreateMissing {
		subs, lErr := s.q.ListSubmissionsByBatchID(ctx, b.ID)
		if lErr != nil {
			return lErr
		}
		unbound := 0
		for _, sub := range subs {
			if sub.StudentID == nil || *sub.StudentID == "" {
				unbound++
			}
		}
		preHashes, err = precomputeUnusablePasswordHashes(unbound + 2)
		if err != nil {
			return err
		}
	}

	for round := 0; round < 3; round++ {
		var retiredFigs, retiredCorrs []string
		var oldExportKeys []*string
		resp, txErr := withTransientRetry(ctx, func() (autoClaimStudentsResp, error) {
			retiredFigs, retiredCorrs, oldExportKeys = nil, nil, nil
			return s.autoClaimStudentsTx(ctx, actor, b.ID, req.CreateMissing, preHashes, &oldExportKeys, &retiredFigs, &retiredCorrs)
		})
		if errors.Is(txErr, errNeedMoreRosterHashes) && req.CreateMissing && round < 2 {
			more, hErr := precomputeUnusablePasswordHashes(16)
			if hErr != nil {
				return hErr
			}
			preHashes = append(preHashes, more...)
			continue
		}
		if txErr != nil {
			return txErr
		}
		s.deleteStorageKeys(context.Background(), oldExportKeys...)
		s.cleanupRetiredAssets(context.Background(), retiredFigs, retiredCorrs, nil, nil)
		s.bridge.WriteJSON(w, http.StatusOK, resp)
		return nil
	}
	return errConflict("并发写入冲突，请稍后重试")
}

func (s *Service) autoClaimStudentsTx(
	ctx context.Context,
	actor Actor,
	batchID string,
	createMissing bool,
	preHashes []string,
	oldExportKeys *[]*string,
	retiredFigs, retiredCorrs *[]string,
) (autoClaimStudentsResp, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return autoClaimStudentsResp{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := s.q.WithTx(tx)

	// Global lock order: batches -> classes -> submissions -> question_results -> users -> memberships -> mistakes
	batch, err := q.LockBatchByID(ctx, batchID)
	if err != nil {
		if db.IsNotFound(err) {
			return autoClaimStudentsResp{}, errNotFound("记录不存在")
		}
		return autoClaimStudentsResp{}, err
	}
	if err := checkOwner(actor, batch.OwnerID); err != nil {
		return autoClaimStudentsResp{}, err
	}
	if err := requireOffline(ctx, tx, batch.ID); err != nil {
		return autoClaimStudentsResp{}, err
	}
	if batch.ClassID == nil {
		return autoClaimStudentsResp{}, errConflict("请先在批次设置中关联班级")
	}
	cls, err := q.LockClassByID(ctx, *batch.ClassID)
	if err != nil {
		if db.IsNotFound(err) {
			return autoClaimStudentsResp{}, errConflict("关联班级不存在")
		}
		return autoClaimStudentsResp{}, err
	}
	if cls.OwnerID != batch.OwnerID {
		return autoClaimStudentsResp{}, errForbidden("没有权限")
	}
	subs, err := q.LockSubmissionsByBatchID(ctx, batch.ID)
	if err != nil {
		return autoClaimStudentsResp{}, err
	}

	rosterByName, err := listActiveClassRosterByNameTx(ctx, tx, cls.ID)
	if err != nil {
		return autoClaimStudentsResp{}, err
	}
	occupied := make(map[string]bool, len(subs))
	candBySub := make(map[string]string, len(subs))
	candCount := make(map[string]int, len(subs))
	var unbound []sqlcgen.Submission
	for _, sub := range subs {
		if sub.StudentID != nil && *sub.StudentID != "" {
			occupied[*sub.StudentID] = true
			continue
		}
		unbound = append(unbound, sub)
		if cand := firstValidStudentName(sub.DetectedStudentName, sub.Label); cand != "" {
			candBySub[sub.ID] = cand
			candCount[cand]++
		}
	}

	type claimPlan struct {
		sub       sqlcgen.Submission
		name      string
		studentID string
		createNew bool
	}
	var plans []claimPlan
	var out autoClaimStudentsResp
	needCreate := 0
	for _, sub := range unbound {
		cand := candBySub[sub.ID]
		if cand == "" || candCount[cand] > 1 {
			out.Skipped++
			continue
		}
		if batch.Published {
			if validatePublishedClaimSubmissionSettledTx(ctx, tx, q, sub) != nil {
				out.Skipped++
				continue
			}
		}
		ids := rosterByName[cand]
		switch {
		case len(ids) > 1:
			out.Skipped++
		case len(ids) == 1:
			if occupied[ids[0]] {
				out.Skipped++
				continue
			}
			occupied[ids[0]] = true
			plans = append(plans, claimPlan{sub: sub, name: cand, studentID: ids[0]})
			out.Matched++
		default:
			if !createMissing {
				out.Skipped++
				continue
			}
			needCreate++
			plans = append(plans, claimPlan{sub: sub, name: cand, createNew: true})
			out.Created++
		}
	}
	if needCreate > len(preHashes) {
		return autoClaimStudentsResp{}, errNeedMoreRosterHashes
	}
	if len(plans) == 0 {
		return out, tx.Commit(ctx)
	}

	qrsBySub := make(map[string][]sqlcgen.QuestionResult, len(plans))
	var allQRs []sqlcgen.QuestionResult
	var slotByID, slotByNo map[string]*sourceQuestionInfo
	if batch.Published {
		slotByID, slotByNo = loadPaperSlotMapTx(ctx, q, batch.PaperID)
		for _, pl := range plans {
			if pl.sub.Status == "done" {
				qrs, lErr := q.LockQuestionResultsBySubmissionID(ctx, pl.sub.ID)
				if lErr != nil {
					return autoClaimStudentsResp{}, lErr
				}
				qrsBySub[pl.sub.ID] = qrs
				allQRs = append(allQRs, qrs...)
			}
		}
	}

	stamp := s.now()
	hashIdx := 0
	boundSubs := make([]sqlcgen.Submission, 0, len(plans))
	for i := range plans {
		if plans[i].createNew {
			uid, iErr := insertInternalClassRosterStudentTx(ctx, tx, cls.ID, plans[i].name, preHashes[hashIdx], stamp)
			if iErr != nil {
				return autoClaimStudentsResp{}, iErr
			}
			hashIdx++
			plans[i].studentID = uid
		}
		cp := plans[i].sub
		sid := plans[i].studentID
		cp.StudentID = &sid
		boundSubs = append(boundSubs, cp)
	}

	if batch.Published && len(allQRs) > 0 {
		if err := prelockMultiSubMistakesTx(ctx, tx, q, batch.OwnerID, boundSubs, allQRs); err != nil {
			return autoClaimStudentsResp{}, err
		}
	}

	for _, pl := range plans {
		nextLabel := pl.sub.Label
		if isMachineSubmissionLabel(nextLabel) {
			nextLabel = pl.name
		}
		subStamp := nextUpdatedAt(stamp, pl.sub.UpdatedAt)
		if _, err := tx.Exec(ctx, `
			UPDATE submissions
			SET student_id = $2, label = $3, updated_at = $4, export_key = NULL, export_detailed_key = NULL
			WHERE id = $1`,
			pl.sub.ID, pl.studentID, nextLabel, subStamp,
		); err != nil {
			return autoClaimStudentsResp{}, err
		}
		*oldExportKeys = append(*oldExportKeys, pl.sub.ExportKey, pl.sub.ExportDetailedKey)
		updated, err := q.GetSubmissionByID(ctx, pl.sub.ID)
		if err != nil {
			return autoClaimStudentsResp{}, err
		}
		if batch.Published && updated.Status == "done" {
			if err := s.syncOfflineSubmissionStudentMistakesTx(
				ctx, tx, q, batch, updated, qrsBySub[updated.ID], slotByID, slotByNo,
				pl.studentID, subStamp, retiredFigs, retiredCorrs,
			); err != nil {
				return autoClaimStudentsResp{}, err
			}
		}
		if err := publishSubmissionEventTx(ctx, tx, updated); err != nil {
			return autoClaimStudentsResp{}, err
		}
	}

	return out, tx.Commit(ctx)
}
