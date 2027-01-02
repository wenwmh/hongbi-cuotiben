package grading

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type undoResultReq struct {
	Token string `json:"token"`
}

func (s *Service) handleUndoResult(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	rid, err := validateID(chi.URLParam(r, "resultId"))
	if err != nil {
		return err
	}
	var req undoResultReq
	if err := s.bridge.DecodeStrictJSON(w, r, 0, &req); err != nil {
		return err
	}
	tok := strings.TrimSpace(req.Token)
	if tok == "" || len(tok) > 128 {
		return errBadRequest("数据校验失败")
	}

	origQR, err := s.q.GetQuestionResultByID(r.Context(), rid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	_, b, err := s.readSub(r.Context(), actor, origQR.SubmissionID)
	if err != nil {
		return err
	}

	snap, ok := s.undo.Get(tok)
	if ok && (snap.OwnerID != actor.ID || snap.ResultID != origQR.ID) {
		return errConflict("该次改判不可撤销")
	}

	type undoOut struct {
		replay       bool
		row          sqlcgen.QuestionResult
		oldExp       *string
		oldExpDet    *string
		retiredFigs  []string
		retiredCorrs []string
		retiredSlice *string
	}
	out, err := withTransientRetry(r.Context(), func() (undoOut, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return undoOut{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		// Lock order: batches -> submissions -> question_results -> users -> mistakes
		liveBatch, err := qtx.LockBatchByID(r.Context(), b.ID)
		if err != nil {
			return undoOut{}, errNotFound("记录不存在")
		}
		if err := checkOwner(actor, liveBatch.OwnerID); err != nil {
			return undoOut{}, err
		}
		sub, err := qtx.LockSubmissionByID(r.Context(), origQR.SubmissionID)
		if err != nil {
			return undoOut{}, errNotFound("记录不存在")
		}
		live, err := qtx.LockQuestionResultByID(r.Context(), origQR.ID)
		if err != nil {
			return undoOut{}, errNotFound("记录不存在")
		}
		if err := checkResultWriteAllowedTx(
			r.Context(), tx, qtx, liveBatch, sub.ID,
			"当前批次已发布成绩，请先撤回发布后再撤销改判",
			"该答卷已发还给学生，无法撤销改判",
		); err != nil {
			return undoOut{}, err
		}
		if sub.Status != "done" || live.Status == "regrading" {
			return undoOut{}, errConflict("本题正在处理中，暂不可撤销")
		}
		if !ok || resultVersionDigest(live) != snap.ExpectedResultDigest {
			var replay bool
			if err := tx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM result_review_events WHERE result_id=$1 AND version=$2 AND actor_id=$3 AND undo_token=$4)`, live.ID, live.UpdatedAt, actor.ID, tok).Scan(&replay); err != nil {
				return undoOut{}, err
			}
			if replay {
				return undoOut{row: live, replay: true}, nil
			}
			return undoOut{}, errConflict("该题之后已有新修改，不能撤销较早的操作")
		}
		userIDs := []string{liveBatch.OwnerID}
		hasStudent := sub.StudentID != nil && *sub.StudentID != "" && *sub.StudentID != liveBatch.OwnerID
		if hasStudent {
			userIDs = append(userIDs, *sub.StudentID)
		}
		sort.Strings(userIDs)
		if _, err := qtx.LockUsersByIDs(r.Context(), userIDs); err != nil {
			return undoOut{}, err
		}

		curM, err := findMistakeForResultTx(r.Context(), qtx, liveBatch.OwnerID, live)
		if err != nil {
			return undoOut{}, err
		}
		var curStuM *MistakeRow
		if hasStudent {
			curStuM, err = findMistakeForResultTx(r.Context(), qtx, *sub.StudentID, live)
			if err != nil {
				return undoOut{}, err
			}
		}
		mIDSet := make(map[string]bool)
		if curM != nil {
			mIDSet[curM.ID] = true
		}
		if snap.ExpectedMistakeID != nil {
			mIDSet[*snap.ExpectedMistakeID] = true
		}
		if curStuM != nil {
			mIDSet[curStuM.ID] = true
		}
		if snap.ExpectedStudentMistakeID != nil {
			mIDSet[*snap.ExpectedStudentMistakeID] = true
		}
		lockedByID := make(map[string]MistakeRow, len(mIDSet))
		if len(mIDSet) > 0 {
			allMIDs := make([]string, 0, len(mIDSet))
			for id := range mIDSet {
				allMIDs = append(allMIDs, id)
			}
			sort.Strings(allMIDs)
			lockedRows, lErr := qtx.LockMistakesByIDs(r.Context(), allMIDs)
			if lErr != nil {
				return undoOut{}, lErr
			}
			for _, m := range mistakeSliceFromAny(lockedRows) {
				lockedByID[m.ID] = m
			}
		}
		if snap.ExpectedMistakeID == nil {
			if curM != nil {
				return undoOut{}, errConflict("关联错题之后已有新变化，不能撤销该次改判")
			}
		} else {
			lm, ok := lockedByID[*snap.ExpectedMistakeID]
			if !ok || curM == nil || curM.ID != lm.ID || mistakeVersionDigest(&lm) != derefStr(snap.ExpectedMistakeDigest) {
				return undoOut{}, errConflict("关联错题之后已有新订正或编辑，不能撤销该次改判")
			}
		}
		if snap.StudentOwnerID != nil {
			if snap.ExpectedStudentMistakeID == nil {
				if curStuM != nil {
					return undoOut{}, errConflict("关联学生错题之后已有新变化，不能撤销该次改判")
				}
			} else {
				lsm, ok := lockedByID[*snap.ExpectedStudentMistakeID]
				if !ok || curStuM == nil || curStuM.ID != lsm.ID || mistakeVersionDigest(&lsm) != derefStr(snap.ExpectedStudentMistakeDigest) {
					return undoOut{}, errConflict("关联学生错题之后已有新订正或编辑，不能撤销该次改判")
				}
			}
		}

		ts := nextUpdatedAt(s.now(), live.UpdatedAt)
		restoredInput := snap.PreviousResult
		restoredInput.UpdatedAt = ts
		restoredRow, err := upsertQuestionResultTx(r.Context(), qtx, restoredInput)
		if err != nil {
			return undoOut{}, err
		}
		if snap.PreviousRecheckAudit != nil {
			if err := updateRecheckAuditTx(r.Context(), tx, restoredRow.ID, *snap.PreviousRecheckAudit); err != nil {
				return undoOut{}, err
			}
		}

		var retiredFigs, retiredCorrs []string
		if !snap.StateOnly {
			if snap.PreviousMistake != nil {
				restoredM, err := restoreMistakeSourceTx(r.Context(), qtx, *snap.PreviousMistake, restoredRow)
				if err != nil {
					return undoOut{}, err
				}
				if curM != nil && curM.ID != snap.PreviousMistake.ID {
					if curM.FigureImageKey != nil {
						retiredFigs = append(retiredFigs, *curM.FigureImageKey)
					}
					_ = qtx.DeleteMistakeByID(r.Context(), curM.ID)
				}
				restoredM.UpdatedAt = s.now()
				if _, err := upsertMistakeRowTx(r.Context(), qtx, restoredM, false, ""); err != nil {
					return undoOut{}, err
				}
			} else if curM != nil {
				if curM.FigureImageKey != nil {
					retiredFigs = append(retiredFigs, *curM.FigureImageKey)
				}
				_ = qtx.DeleteMistakeByID(r.Context(), curM.ID)
			}

			if hasStudent {
				if snap.PreviousStudentMistake != nil {
					restoredStuM, err := restoreMistakeSourceTx(r.Context(), qtx, *snap.PreviousStudentMistake, restoredRow)
					if err != nil {
						return undoOut{}, err
					}
					if curStuM != nil && curStuM.ID != snap.PreviousStudentMistake.ID {
						if curStuM.FigureImageKey != nil {
							retiredFigs = append(retiredFigs, *curStuM.FigureImageKey)
						}
						retiredCorrs = append(retiredCorrs, collectMistakeCorrectionImageKeys(curStuM)...)
						if err := qtx.DeleteMistakeByID(r.Context(), curStuM.ID); err != nil {
							return undoOut{}, err
						}
					}
					restoredStuM.UpdatedAt = s.now()
					if _, err := upsertMistakeRowTx(r.Context(), qtx, restoredStuM, false, ""); err != nil {
						return undoOut{}, err
					}
				} else {
					var slot *sourceQuestionInfo
					if restoredRow.PaperQuestionID != nil {
						if pq, pErr := qtx.GetPaperQuestionByID(r.Context(), *restoredRow.PaperQuestionID); pErr == nil {
							slot = fromPaperQuestionRow(pq)
						}
					}
					if err := syncReturnedStudentMistakeTx(r.Context(), qtx, liveBatch, sub, restoredRow, slot, s.now(), &retiredFigs, &retiredCorrs); err != nil {
						return undoOut{}, err
					}
				}
			}

		}
		_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, sub, s.now())
		if err != nil {
			return undoOut{}, err
		}
		var receipt *string
		if snap.Idempotent {
			receipt = &tok
		}
		if err := recordDecision(r.Context(), tx, restoredRow, actor.ID, "undo", receipt); err != nil {
			return undoOut{}, err
		}
		if err := publishResultEventTx(r.Context(), tx, liveBatch.ID, restoredRow); err != nil {
			return undoOut{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return undoOut{}, err
		}
		var retiredSlice *string
		if live.AnswerSliceKey != nil && derefStr(restoredRow.AnswerSliceKey) != *live.AnswerSliceKey {
			retiredSlice = live.AnswerSliceKey
		}
		return undoOut{
			row: restoredRow, oldExp: oldExp, oldExpDet: oldExpDet,
			retiredFigs: retiredFigs, retiredCorrs: retiredCorrs, retiredSlice: retiredSlice,
		}, nil
	})
	if err != nil {
		return err
	}

	if out.replay {
		view := toQuestionResultView(out.row)
		enrichQuestionResultView(r.Context(), s.pool, &view)
		s.bridge.WriteJSON(w, http.StatusOK, view)
		return nil
	}
	relUndo := s.undo.Delete(tok)
	bg := context.Background()
	s.deleteStorageKeys(bg, out.oldExp, out.oldExpDet)
	slices := append([]releasedSliceEntry(nil), relUndo.Slices...)
	if out.retiredSlice != nil {
		slices = append(slices, releasedSliceEntry{Key: *out.retiredSlice, ResultID: out.row.ID})
	}
	owners := []string{b.OwnerID}
	if snap.PreviousStudentMistake != nil {
		owners = append(owners, snap.PreviousStudentMistake.OwnerID)
	}
	s.cleanupRetiredAssets(bg, append(out.retiredFigs, relUndo.Figures...), append(out.retiredCorrs, relUndo.Corrections...), slices, owners)
	view := toQuestionResultView(out.row)
	enrichQuestionResultView(r.Context(), s.pool, &view)
	s.bridge.WriteJSON(w, http.StatusOK, view)
	return nil
}

func restoreMistakeSourceTx(ctx context.Context, q *sqlcgen.Queries, prev MistakeRow, restored sqlcgen.QuestionResult) (MistakeRow, error) {
	target := restored
	if prev.QuestionResultID != nil && *prev.QuestionResultID != restored.ID {
		if other, err := q.GetQuestionResultByID(ctx, *prev.QuestionResultID); err == nil {
			target = other
		} else {
			return prev, nil
		}
	}
	_, paperQID, reconciled, err := resolveMistakeSourceTx(ctx, q, target, nil, &prev)
	if err != nil {
		return prev, err
	}
	row := prev
	if reconciled != nil {
		row = *reconciled
	}
	visible := true
	if sub, sErr := q.GetSubmissionByID(ctx, target.SubmissionID); sErr == nil {
		if batch, bErr := q.GetBatchByID(ctx, sub.BatchID); bErr == nil {
			visible = row.OwnerID == batch.OwnerID || (batch.Published && batch.ShowAnswers)
		}
	}
	row.PaperQuestionID = paperQID
	if !visible || hasUnverifiedAnalysisWarning(row.AnalysisLatex, nil) {
		row.AnalysisLatex = ""
	}
	return row, nil
}
