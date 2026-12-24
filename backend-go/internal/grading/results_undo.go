package grading

import (
	"context"
	"net/http"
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
	if !ok || snap.OwnerID != actor.ID || snap.ResultID != origQR.ID {
		return errConflict("该次改判已过期或不可撤销")
	}

	type undoOut struct {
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
		sub, err := qtx.LockSubmissionByID(r.Context(), origQR.SubmissionID)
		if err != nil {
			return undoOut{}, errNotFound("记录不存在")
		}
		live, err := qtx.LockQuestionResultByID(r.Context(), origQR.ID)
		if err != nil {
			return undoOut{}, errNotFound("记录不存在")
		}
		if sub.Status != "done" || live.Status == "regrading" {
			return undoOut{}, errConflict("本题正在处理中，暂不可撤销")
		}
		if resultVersionDigest(live) != snap.ExpectedResultDigest {
			return undoOut{}, errConflict("该题之后已有新修改，不能撤销较早的操作")
		}
		if sub.StudentID != nil && *sub.StudentID != "" && *sub.StudentID != liveBatch.OwnerID {
			if _, err := qtx.LockUserByID(r.Context(), *sub.StudentID); err != nil {
				return undoOut{}, err
			}
		}

		curM, err := findMistakeForResultTx(r.Context(), qtx, liveBatch.OwnerID, live)
		if err != nil {
			return undoOut{}, err
		}
		if snap.ExpectedMistakeID == nil {
			if curM != nil {
				return undoOut{}, errConflict("关联错题之后已有新变化，不能撤销该次改判")
			}
		} else {
			lmRaw, lErr := qtx.LockMistakeByID(r.Context(), *snap.ExpectedMistakeID)
			if lErr != nil {
				return undoOut{}, errConflict("关联错题之后已有新订正或编辑，不能撤销该次改判")
			}
			lm := mistakeFromAny(lmRaw)
			if curM == nil || lm.ID != *snap.ExpectedMistakeID || mistakeVersionDigest(&lm) != derefStr(snap.ExpectedMistakeDigest) {
				return undoOut{}, errConflict("关联错题之后已有新订正或编辑，不能撤销该次改判")
			}
		}

		ts := nextUpdatedAt(s.now(), live.UpdatedAt)
		restoredInput := snap.PreviousResult
		restoredInput.UpdatedAt = ts
		restoredRow, err := upsertQuestionResultTx(r.Context(), qtx, restoredInput)
		if err != nil {
			return undoOut{}, err
		}

		var retiredFigs, retiredCorrs []string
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

		if sub.StudentID != nil && *sub.StudentID != "" && *sub.StudentID != liveBatch.OwnerID {
			curStuM, _ := findMistakeForResultTx(r.Context(), qtx, *sub.StudentID, live)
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
					_ = qtx.DeleteMistakeByID(r.Context(), curStuM.ID)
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

		_, oldExp, oldExpDet, err := recomputeSubmissionTx(r.Context(), qtx, sub, s.now())
		if err != nil {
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
	s.cleanupRetiredAssets(bg, append(out.retiredFigs, relUndo.Figures...), out.retiredCorrs, slices, owners)
	s.bridge.WriteJSON(w, http.StatusOK, toQuestionResultView(out.row))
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
	if !visible {
		row.AnalysisLatex = ""
	}
	return row, nil
}
