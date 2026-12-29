package pool_test

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

// @regression HB-REG-REAL-E2E-20261229
func TestQuestionTopicAndCandidateScope(t *testing.T) {
	env := setupPGEnv(t)
	owner := env.teacher1
	topic := decodeJSON[pool.TopicView](t, env.do(owner.Cookie, "POST", "/api/topics", map[string]string{"title": "圆的面积"}))
	foreign := decodeJSON[pool.TopicView](t, env.do(env.teacher2.Cookie, "POST", "/api/topics", map[string]string{"title": "圆的面积"}))
	_, err := env.pg.Pool.Exec(t.Context(), `INSERT INTO questions(id,owner_id,pool_status,stem_latex,normalized_text,knowledge_points,created_at,updated_at)
 VALUES ('official',$1,'verified','面积计算','面积计算','["几何","圆的面积"]',now(),now()),
 ('candidate',$1,'candidate','面积计算草稿','面积计算草稿',jsonb_build_array($2::text),now(),now())`, owner.ID, topic.ID)
	if err != nil {
		t.Fatal(err)
	}
	for query, want := range map[string]string{
		"":                      "official",
		"topicId=" + topic.ID:   "official",
		"topicId=" + foreign.ID: "",
		"topicId=" + topic.ID + "&poolStatus=candidate": "candidate",
		"q=面积计算&structured=1":                           "official",
		"q=面积计算&structured=1&poolStatus=candidate":      "candidate",
	} {
		rec := env.do(owner.Cookie, "GET", "/api/questions?"+query, nil)
		got := decodeJSON[pool.ListPoolQuestionsResponse](t, rec)
		if rec.Code != 200 || (want == "" && got.Total != 0) ||
			(want != "" && (got.Total != 1 || len(got.Items) != 1 || got.Items[0].ID != want)) {
			t.Fatalf("query %q expected %q, got %s", query, want, rec.Body.String())
		}
	}
}
