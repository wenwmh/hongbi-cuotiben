package classroom

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type lockedMergeSub struct {
	id, batchID, label, exportKey, exportDetailedKey string
}

type lockedMergeAsgnSub struct {
	id, assignmentID string
}

func lockMergeBatchesAndAssignmentsTx(ctx context.Context, tx pgx.Tx, classID, sourceID, targetID string) error {
	rows, err := tx.Query(ctx, `
		SELECT id FROM batches
		WHERE class_id = $1
		   OR id IN (SELECT batch_id FROM submissions WHERE student_id IN ($2, $3))
		ORDER BY id COLLATE "C" ASC
		FOR UPDATE`, classID, sourceID, targetID)
	if err != nil {
		return err
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
	}
	rows.Close()
	return rows.Err()
}

func lockMergeSubmissionsTx(ctx context.Context, tx pgx.Tx, sourceID, targetID string) ([]lockedMergeSub, map[string]bool, error) {
	rows, err := tx.Query(ctx, `
		SELECT id, batch_id, student_id, label, COALESCE(export_key, ''), COALESCE(export_detailed_key, '')
		FROM submissions
		WHERE student_id IN ($1, $2)
		ORDER BY id COLLATE "C" ASC
		FOR UPDATE`, sourceID, targetID)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var sourceSubs []lockedMergeSub
	targetBatches := make(map[string]bool)
	for rows.Next() {
		var s lockedMergeSub
		var sid string
		if err := rows.Scan(&s.id, &s.batchID, &sid, &s.label, &s.exportKey, &s.exportDetailedKey); err != nil {
			return nil, nil, err
		}
		if sid == sourceID {
			sourceSubs = append(sourceSubs, s)
		} else {
			targetBatches[s.batchID] = true
		}
	}
	return sourceSubs, targetBatches, rows.Err()
}

func lockMergeAssignmentSubmissionsTx(ctx context.Context, tx pgx.Tx, sourceID, targetID string) ([]lockedMergeAsgnSub, map[string]bool, error) {
	rows, err := tx.Query(ctx, `
		SELECT id, assignment_id, student_id
		FROM assignment_submissions
		WHERE student_id IN ($1, $2)
		ORDER BY id COLLATE "C" ASC
		FOR UPDATE`, sourceID, targetID)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var sourceList []lockedMergeAsgnSub
	targetAsgns := make(map[string]bool)
	for rows.Next() {
		var a lockedMergeAsgnSub
		var sid string
		if err := rows.Scan(&a.id, &a.assignmentID, &sid); err != nil {
			return nil, nil, err
		}
		if sid == sourceID {
			sourceList = append(sourceList, a)
		} else {
			targetAsgns[a.assignmentID] = true
		}
	}
	return sourceList, targetAsgns, rows.Err()
}

func lockAndValidateMergeStudentsTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	classID, sourceID, targetID string,
) (sqlcgen.LockUserByIDRow, sqlcgen.LockUserByIDRow, error) {
	uids := []string{sourceID, targetID}
	sort.Strings(uids)
	locked := make(map[string]sqlcgen.LockUserByIDRow, 2)
	for _, uid := range uids {
		u, err := qtx.LockUserByID(ctx, uid)
		if err != nil {
			if db.IsNotFound(err) {
				return sqlcgen.LockUserByIDRow{}, sqlcgen.LockUserByIDRow{}, errNotFound("学生不存在")
			}
			return sqlcgen.LockUserByIDRow{}, sqlcgen.LockUserByIDRow{}, err
		}
		locked[uid] = u
	}
	rows, err := tx.Query(ctx, `
		SELECT student_id FROM memberships
		WHERE class_id = $1 AND student_id IN ($2, $3)
		ORDER BY id COLLATE "C" ASC
		FOR UPDATE`, classID, sourceID, targetID)
	if err != nil {
		return sqlcgen.LockUserByIDRow{}, sqlcgen.LockUserByIDRow{}, err
	}
	inClass := make(map[string]bool, 2)
	for rows.Next() {
		var sid string
		if err := rows.Scan(&sid); err != nil {
			rows.Close()
			return sqlcgen.LockUserByIDRow{}, sqlcgen.LockUserByIDRow{}, err
		}
		inClass[sid] = true
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return sqlcgen.LockUserByIDRow{}, sqlcgen.LockUserByIDRow{}, err
	}
	if !inClass[sourceID] || !inClass[targetID] {
		return sqlcgen.LockUserByIDRow{}, sqlcgen.LockUserByIDRow{}, errNotFound("源学生或目标学生不属于当前班级")
	}
	srcU, tgtU := locked[sourceID], locked[targetID]
	if srcU.Role != "student" || tgtU.Role != "student" || tgtU.Disabled {
		return sqlcgen.LockUserByIDRow{}, sqlcgen.LockUserByIDRow{}, errBadRequest("仅支持合并有效学生档案")
	}
	if !strings.HasPrefix(srcU.Username, "roster_") {
		return sqlcgen.LockUserByIDRow{}, sqlcgen.LockUserByIDRow{}, errConflict("源档案已开通登录账号，不可作为内部档案被合并")
	}
	return srcU, tgtU, nil
}

func lockMergeStudentMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	sourceID, targetID string,
) ([]sqlcgen.GetMistakeLiteByIDRow, []sqlcgen.GetMistakeLiteByIDRow, error) {
	rows, err := tx.Query(ctx, `
		SELECT id FROM mistakes
		WHERE owner_id IN ($1, $2)
		ORDER BY id COLLATE "C" ASC
		FOR UPDATE`, sourceID, targetID)
	if err != nil {
		return nil, nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	var srcList, tgtList []sqlcgen.GetMistakeLiteByIDRow
	for _, id := range ids {
		m, err := qtx.GetMistakeLiteByID(ctx, id)
		if err != nil {
			return nil, nil, err
		}
		if m.OwnerID == sourceID {
			srcList = append(srcList, m)
		} else {
			tgtList = append(tgtList, m)
		}
	}
	return srcList, tgtList, nil
}

func mergeStudentMistakesRecordsTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	targetID string,
	sourceMistakes, targetMistakes []sqlcgen.GetMistakeLiteByIDRow,
	stamp time.Time,
	retiredFigs *[]string,
) (int, error) {
	byQID := make(map[string]*sqlcgen.GetMistakeLiteByIDRow)
	byResID := make(map[string]*sqlcgen.GetMistakeLiteByIDRow)
	register := func(m *sqlcgen.GetMistakeLiteByIDRow) {
		if qid := deref(m.QuestionID); qid != "" && byQID[qid] == nil {
			byQID[qid] = m
		}
		for _, rid := range extractMistakeHistory(*m) {
			if rid != "" && byResID[rid] == nil {
				byResID[rid] = m
			}
		}
	}
	for i := range targetMistakes {
		register(&targetMistakes[i])
	}

	merged := 0
	for i := range sourceMistakes {
		sm := sourceMistakes[i]
		var hit *sqlcgen.GetMistakeLiteByIDRow
		if qid := deref(sm.QuestionID); qid != "" {
			hit = byQID[qid]
		}
		if hit == nil {
			for _, rid := range extractMistakeHistory(sm) {
				if hit = byResID[rid]; hit != nil {
					break
				}
			}
		}
		if hit == nil {
			if _, err := tx.Exec(ctx, `UPDATE mistakes SET owner_id = $2, updated_at = $3 WHERE id = $1`, sm.ID, targetID, stamp); err != nil {
				return 0, err
			}
			sm.OwnerID = targetID
			cp := sm
			register(&cp)
			merged++
			continue
		}
		topics, corrs, simRaw, fav, absorbedHist, err := mergeMistakeStateTx(ctx, qtx, hit, &sm, retiredFigs)
		if err != nil {
			return 0, err
		}
		nextHist := normalizeHistoryIDs(append(extractMistakeHistory(*hit), absorbedHist...))
		qrID := hit.QuestionResultID
		wrongLatex := hit.StudentWrongLatex
		if sm.UpdatedAt.After(hit.UpdatedAt) && sm.QuestionResultID != nil {
			qrID = sm.QuestionResultID
			if sm.StudentWrongLatex != "" {
				wrongLatex = sm.StudentWrongLatex
			}
		}
		nextQID := hit.QuestionID
		if nextQID == nil {
			nextQID = sm.QuestionID
		}
		var simA []json.RawMessage
		_ = json.Unmarshal(simRaw, &simA)
		upd, err := qtx.UpsertMistakeWithVector(ctx, sqlcgen.UpsertMistakeWithVectorParams{
			ID: hit.ID, OwnerID: targetID, QuestionResultID: qrID, PaperQuestionID: hit.PaperQuestionID,
			QuestionID: nextQID, Title: hit.Title, StemLatex: hit.StemLatex, StudentWrongLatex: wrongLatex,
			AnalysisLatex: hit.AnalysisLatex, FigureSvg: hit.FigureSvg, FigureImageKey: hit.FigureImageKey,
			FigureMode: hit.FigureMode, TopicIds: mustJSON(topics), Favorite: fav,
			Mastered: hit.Mastered && sm.Mastered, Corrections: mustJSON(corrs), SimilarItems: mustJSON(simA),
			AttemptCount: int32(max(1, len(nextHist))), HistoryResultIds: mustJSON(nextHist),
			NormalizedText: hit.NormalizedText, Column21: "", EmbeddingSpace: hit.EmbeddingSpace,
			CreatedAt: hit.CreatedAt, UpdatedAt: stamp, Column25: true,
		})
		if err != nil {
			return 0, err
		}
		*hit = sqlcgen.GetMistakeLiteByIDRow(upd)
		register(hit)
		merged++
	}
	return merged, nil
}
