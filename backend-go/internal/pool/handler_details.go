package pool

import "net/http"

// Resolve only the selected basket, in its original order, in one round trip.
func (s *Service) questionDetails(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var request struct {
		QuestionIDs []string `json:"questionIds"`
	}
	if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &request); err != nil {
		return err
	}
	ids := request.QuestionIDs
	if len(ids) == 0 || len(ids) > 200 || len(ids) != len(sortedUnique(ids)) {
		return errBad("请选择 1 至 200 道不同的题目")
	}
	rows, err := s.pool.Query(r.Context(), "SELECT "+poolQuestionSelectFull+`
 FROM questions WHERE owner_id=$1 AND id=ANY($2::text[]) ORDER BY array_position($2,id)`, actor.ID, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	items := make([]PoolQuestionView, 0, len(ids))
	for rows.Next() {
		row, err := scanPoolQuestionRow(rows)
		if err != nil {
			return err
		}
		items = append(items, buildPoolQuestionView(row, 0, false))
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(items) != len(ids) {
		return errNotFound("所选题目不存在")
	}
	if err := s.attachLiveUsageCounts(r.Context(), items, "", false); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, ListPoolQuestionsResponse{Items: items, Total: len(items)})
	return nil
}
