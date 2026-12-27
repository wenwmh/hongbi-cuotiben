package pool

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
)

// knowledge_points is also read by paper editing, grading and mistake sync.
// Keep one ordered list so edits through those routes remain visible.
type classificationInput struct {
	PrimaryTopic     *string   `json:"primaryTopic"`
	SecondaryTopics  *[]string `json:"secondaryTopics"`
	Tags             *[]string `json:"tags"`
	Difficulty       *string   `json:"difficulty"`
	AssessmentSource *string   `json:"assessmentSource"`
	VectorReviewed   *bool     `json:"vectorReviewed"`
}

type classificationView struct {
	PrimaryTopic         string   `json:"primaryTopic"`
	SecondaryTopics      []string `json:"secondaryTopics"`
	Tags                 []string `json:"tags"`
	Difficulty           *string  `json:"difficulty"`
	AssessmentSource     *string  `json:"assessmentSource"`
	PendingVector        bool     `json:"pendingVector"`
	ClassErrorRate       *float64 `json:"classErrorRate"`
	ClassApplicableCount int      `json:"classApplicableCount"`
	AssemblyCount        int      `json:"assemblyCount"`
}

func validClassificationFilter(difficulty, source string) bool {
	switch difficulty {
	case "", "easy", "medium", "hard":
	default:
		return false
	}
	switch source {
	case "", "homework", "exit_ticket", "exam":
		return true
	}
	return false
}

func (c classificationInput) topics(existing []string) ([]string, error) {
	if c.Difficulty != nil && (*c.Difficulty == "" || !validClassificationFilter(*c.Difficulty, "")) {
		return nil, errBad("无效难度")
	}
	if c.AssessmentSource != nil && (*c.AssessmentSource == "" || !validClassificationFilter("", *c.AssessmentSource)) {
		return nil, errBad("无效来源")
	}
	if c.Tags == nil && c.PrimaryTopic == nil && c.SecondaryTopics == nil {
		return existing, nil
	}
	if c.Tags != nil {
		existing = *c.Tags
	}
	var primary string
	var secondary []string
	if len(existing) > 0 {
		primary, secondary = existing[0], existing[1:]
	}
	if c.PrimaryTopic != nil {
		primary = *c.PrimaryTopic
		if c.Tags != nil {
			secondary = existing
		}
	}
	if c.SecondaryTopics != nil {
		secondary = *c.SecondaryTopics
	}
	if primary == "" && len(secondary) == 0 {
		return []string{}, nil
	}
	values := append([]string{primary}, secondary...)
	if len(values) > 100 {
		return nil, errBad("考点过多")
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(values))
	for _, tag := range values {
		tag = strings.TrimSpace(tag)
		if tag == "" || !validSafeText(tag, 200) {
			return nil, errBad("无效考点")
		}
		if !seen[tag] {
			out = append(out, tag)
			seen[tag] = true
		}
	}
	return out, nil
}

func (c classificationInput) save(ctx context.Context, tx pgx.Tx, id, sourceID string) error {
	if id == sourceID && c.Difficulty == nil && c.AssessmentSource == nil && c.VectorReviewed == nil {
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE questions q SET difficulty=coalesce($3,src.difficulty),
 assessment_source=coalesce($4,src.assessment_source),
 reviewed_svg_hash=CASE WHEN $5::boolean THEN md5(q.figure_svg)
 WHEN NOT $5::boolean THEN NULL ELSE q.reviewed_svg_hash END
 FROM questions src WHERE q.id=$1 AND src.id=$2`, id, sourceID, c.Difficulty, c.AssessmentSource, c.VectorReviewed)
	return err
}

const pendingSVG = `(coalesce(figure_svg,'')<>'' AND reviewed_svg_hash IS DISTINCT FROM md5(figure_svg))`

func (s *Service) projectQuestions(ctx context.Context, items []PoolQuestionView, classID string) error {
	if len(items) == 0 {
		return nil
	}
	ids := make([]string, len(items))
	for i := range items {
		ids[i] = items[i].ID
	}
	rows, err := s.pool.Query(ctx, `SELECT id,difficulty,assessment_source,`+pendingSVG+`,
 (SELECT count(DISTINCT pi.paper_id) FROM paper_items pi WHERE pi.question_id=q.id AND pi.owner_id=q.owner_id),
 stats.n,stats.rate FROM questions q
 LEFT JOIN LATERAL (
 SELECT count(*) n,avg((r.score<r.max_score)::int)::float8 rate
 FROM question_results r JOIN submissions s ON s.id=r.submission_id JOIN batches b ON b.id=s.batch_id
 WHERE $2::text<>'' AND b.class_id=$2 AND b.owner_id=q.owner_id AND r.question_id=q.id
 AND s.status='done' AND r.status='ok' AND r.score IS NOT NULL AND r.recheck->>'status' IS DISTINCT FROM 'pending'
 ) stats ON true WHERE id=ANY($1::text[])`, ids, classID)
	if err != nil {
		return err
	}
	defer rows.Close()
	meta := make(map[string]classificationView, len(items))
	for rows.Next() {
		var id string
		var v classificationView
		if err := rows.Scan(&id, &v.Difficulty, &v.AssessmentSource, &v.PendingVector, &v.AssemblyCount, &v.ClassApplicableCount, &v.ClassErrorRate); err != nil {
			return err
		}
		meta[id] = v
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i, item := range items {
		v := meta[item.ID]
		v.Tags = item.KnowledgePoints
		v.SecondaryTopics = []string{}
		if len(v.Tags) > 0 {
			v.PrimaryTopic, v.SecondaryTopics = v.Tags[0], v.Tags[1:]
		}
		items[i].classificationView = v
	}
	return nil
}

func (s *Service) projectOne(ctx context.Context, v *PoolQuestionView, classID string) error {
	items := []PoolQuestionView{*v}
	if err := s.projectQuestions(ctx, items, classID); err != nil {
		return err
	}
	*v = items[0]
	return nil
}
