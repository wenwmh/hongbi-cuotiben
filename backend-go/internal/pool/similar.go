package pool

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

func (s *Service) handleSimilar(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id := chi.URLParam(r, "id")
	if !validateID(id) {
		return errBad("无效题号")
	}
	seed, err := s.q.GetQuestionByID(r.Context(), id)
	if db.IsNotFound(err) {
		return errNotFound("记录不存在")
	}
	if err != nil {
		return err
	}
	if err := requireOwnerOrAdmin(actor, seed.OwnerID); err != nil {
		return err
	}
	q := r.URL.Query()
	exclude := []string{id}
	for _, raw := range q["excludeIds"] {
		for _, item := range strings.Split(raw, ",") {
			item = strings.TrimSpace(item)
			if item == "" {
				continue
			}
			if !validateID(item) || len(exclude) > 500 {
				return errBad("试题篮 ID 无效或过多")
			}
			exclude = append(exclude, item)
		}
	}
	limit := 10
	if q.Has("limit") {
		limit, err = strconv.Atoi(q.Get("limit"))
		if err != nil || limit < 1 || limit > 100 {
			return errBad("候选数量无效")
		}
	}
	classID := q.Get("classId")
	if classID != "" && !validateID(classID) {
		return errBad("无效班级")
	}
	policy, err := agent.ReadPolicy(r.Context(), s.pool, s.box, seed.OwnerID, "questions")
	if err != nil {
		policy.Space = ""
	}
	rows, err := s.pool.Query(r.Context(), `
 WITH ranked AS (
  SELECT q.id AS candidate_id,
   CASE WHEN q.embedding IS NOT NULL AND seed.embedding IS NOT NULL
       AND seed.embedding_space<>'' AND seed.embedding_space=$5 AND q.embedding_space=seed.embedding_space
    THEN 1-(q.embedding <=> seed.embedding)
    ELSE similarity(coalesce(nullif(q.normalized_text,''),q.stem_latex),
                    coalesce(nullif(seed.normalized_text,''),seed.stem_latex))
   END AS sim
  FROM questions seed JOIN questions q ON q.owner_id=seed.owner_id
   AND q.kind=seed.kind AND q.subject=seed.subject
   AND q.knowledge_points->>0=nullif(seed.knowledge_points->>0,'')
   AND q.difficulty IS NOT DISTINCT FROM seed.difficulty
  WHERE seed.id=$1 AND seed.owner_id=$2 AND q.pool_status='verified'
    AND NOT(q.id=ANY($3::text[]))
 )
 SELECT `+poolQuestionSelectFull+`, count(*) OVER()
 FROM questions JOIN ranked ON id=candidate_id ORDER BY sim DESC NULLS LAST,id LIMIT $4`,
		id, seed.OwnerID, exclude, limit, policy.Space)
	if err != nil {
		return err
	}
	defer rows.Close()
	resp := ListPoolQuestionsResponse{Items: []PoolQuestionView{}}
	for rows.Next() {
		row, err := scanPoolQuestionRow(rows, &resp.Total)
		if err != nil {
			return err
		}
		resp.Items = append(resp.Items, buildPoolQuestionView(row, 0, false))
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if err := s.attachLiveUsageCounts(r.Context(), resp.Items, classID, false); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, resp)
	return nil
}
