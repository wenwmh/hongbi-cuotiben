package pool

import (
	"context"
	"net/http"
	"slices"

	"github.com/jackc/pgx/v5"
)

type taxonomyBatch struct {
	QuestionIDs []string `json:"questionIds"`
	TopicIDs    []string `json:"topicIds"`
	Mode        string   `json:"mode"`
}

// Never sort topic IDs. Position zero is the unique primary in migration 0027.
func orderedTopics(existing, selected []string, mode string) []string {
	if mode == "replace" {
		existing = nil
	}
	result := make([]string, 0, len(existing)+len(selected))
	seen := map[string]bool{}
	for _, ids := range [][]string{existing, selected} {
		for _, id := range ids {
			if !seen[id] {
				seen[id] = true
				result = append(result, id)
			}
		}
	}
	return result
}

func (s *Service) batchTaxonomy(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var batch taxonomyBatch
	if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &batch); err != nil {
		return err
	}
	if batch.Mode != "replace" && batch.Mode != "append" {
		return errBad("请选择替换或追加考点")
	}
	if len(batch.QuestionIDs) < 1 || len(batch.QuestionIDs) > 200 || len(sortedUnique(batch.QuestionIDs)) != len(batch.QuestionIDs) {
		return errBad("请选择 1 至 200 道不同的题目")
	}
	if len(batch.TopicIDs) < 1 || len(batch.TopicIDs) > 100 || len(sortedUnique(batch.TopicIDs)) != len(batch.TopicIDs) {
		return errBad("请选择 1 至 100 个不同的考点")
	}
	for _, ids := range [][]string{batch.QuestionIDs, batch.TopicIDs} {
		for _, id := range ids {
			if !validateID(id) {
				return errBad("题目或考点编号无效")
			}
		}
	}
	ctx := r.Context()
	err = s.taxonomyTx(ctx, actor.ID, func(tx pgx.Tx) error {
		return batch.apply(ctx, tx, actor.ID)
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, map[string]int{"count": len(batch.QuestionIDs)})
	return nil
}

func (batch taxonomyBatch) apply(ctx context.Context, tx pgx.Tx, owner string) error {
	type questionTopics struct {
		ID, Subject string
		IDs, KPs    []string
	}
	rows, err := tx.Query(ctx, `SELECT id,subject,topic_ids,knowledge_points FROM questions WHERE owner_id=$1 AND id=ANY($2::text[])
 ORDER BY id COLLATE "C" FOR UPDATE`, owner, batch.QuestionIDs)
	if err != nil {
		return err
	}
	questions, err := pgx.CollectRows(rows, pgx.RowToStructByPos[questionTopics])
	if err != nil {
		return err
	}
	if len(questions) != len(batch.QuestionIDs) {
		return errNotFound("所选题目不存在")
	}
	subject := questions[0].Subject
	for _, q := range questions {
		if q.Subject != subject {
			return errBad("请按学科分别设置考点")
		}
	}
	nodeRows, err := tx.Query(ctx, `SELECT id,name FROM taxonomy_nodes
 WHERE owner_id=$1 AND subject=$2 AND id=ANY($3::text[])`, owner, subject, batch.TopicIDs)
	if err != nil {
		return err
	}
	nameByID := make(map[string]string, len(batch.TopicIDs))
	for nodeRows.Next() {
		var id, name string
		if err := nodeRows.Scan(&id, &name); err != nil {
			nodeRows.Close()
			return err
		}
		nameByID[id] = name
	}
	if err := nodeRows.Err(); err != nil {
		nodeRows.Close()
		return err
	}
	nodeRows.Close()
	if len(nameByID) != len(batch.TopicIDs) {
		return errBad("考点不存在或与题目学科不符")
	}
	replaceNames := make([]string, len(batch.TopicIDs))
	for i, id := range batch.TopicIDs {
		replaceNames[i] = nameByID[id]
	}
	updates := &pgx.Batch{}
	for _, q := range questions {
		ids := orderedTopics(q.IDs, batch.TopicIDs, batch.Mode)
		if len(ids) > 100 {
			return errBad("每题最多可设置 100 个考点")
		}
		if batch.Mode == "replace" {
			// Explicitly set knowledge_points so replace clears old unadopted AI candidates too.
			if !slices.Equal(q.IDs, ids) || !slices.Equal(q.KPs, replaceNames) {
				updates.Queue(`UPDATE questions SET topic_ids=$1::jsonb,knowledge_points=$2::jsonb,updated_at=clock_timestamp()
    WHERE id=$3 AND owner_id=$4`, ids, replaceNames, q.ID, owner)
			}
		} else if !slices.Equal(q.IDs, ids) {
			// Append only updates topic_ids so the 0034 trigger preserves unadopted AI candidates.
			updates.Queue(`UPDATE questions SET topic_ids=$1::jsonb,updated_at=clock_timestamp()
    WHERE id=$2 AND owner_id=$3`, ids, q.ID, owner)
		}
	}
	if updates.Len() == 0 {
		return nil
	}
	return tx.SendBatch(ctx, updates).Close()
}
