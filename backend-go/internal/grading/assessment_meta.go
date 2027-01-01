package grading

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type assessmentMeta struct {
	inferSource      bool
	AssessmentDate   *string `json:"assessmentDate,omitempty"`
	AssessmentSource *string `json:"assessmentSource,omitempty"`
}

func (m assessmentMeta) withDefaults(created time.Time) assessmentMeta {
	if m.AssessmentDate == nil {
		m.AssessmentDate = strPtr(created.In(time.FixedZone("CST", 8*3600)).Format(time.DateOnly))
	}
	if m.AssessmentSource == nil {
		m.inferSource = true
		m.AssessmentSource = strPtr("homework")
	}
	return m
}

func sourceFromTitle(title string) string {
	for _, word := range []string{"出门考", "出门测", "出口测", "随堂测"} {
		if strings.Contains(title, word) {
			return "exit_ticket"
		}
	}
	for _, word := range []string{"期中", "期末", "月考", "统考", "模拟考", "阶段测"} {
		if strings.Contains(title, word) {
			return "exam"
		}
	}
	return "homework"
}

func (m assessmentMeta) save(ctx context.Context, tx pgx.Tx, id string) error {
	if m.AssessmentDate == nil && m.AssessmentSource == nil {
		return nil
	}
	if m.AssessmentDate != nil {
		if d, err := time.Parse(time.DateOnly, *m.AssessmentDate); err != nil || d.Year() == 0 {
			return errBadRequest("请填写有效的测评日期")
		}
	}
	// Only creation supplies defaults. A later title-only patch keeps the recorded source.
	if m.inferSource {
		var title string
		if err := tx.QueryRow(ctx, `SELECT title FROM batches WHERE id=$1`, id).Scan(&title); err != nil {
			return err
		}
		m.AssessmentSource = strPtr(sourceFromTitle(title))
	}
	if m.AssessmentSource != nil {
		switch *m.AssessmentSource {
		case "exam", "homework", "exit_ticket":
		default:
			return errBadRequest("无效的测评来源")
		}
	}
	_, err := tx.Exec(ctx, `UPDATE batches SET assessment_date=coalesce($2::text::date,assessment_date),assessment_source=coalesce($3,assessment_source) WHERE id=$1`, id, m.AssessmentDate, m.AssessmentSource)
	return err
}

func (s *Service) writeAssessment(w http.ResponseWriter, r *http.Request, status int, b sqlcgen.Batch) error {
	view := s.maskAutoDraftBatch(r.Context(), b)
	if err := s.loadAssessment(r.Context(), b.ID, &view.assessmentMeta); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, status, view)
	return nil
}

func (s *Service) loadAssessment(ctx context.Context, id string, m *assessmentMeta) error {
	return s.pool.QueryRow(ctx, `SELECT to_char(assessment_date,'YYYY-MM-DD'),assessment_source FROM batches WHERE id=$1`, id).Scan(&m.AssessmentDate, &m.AssessmentSource)
}

// Both batch feeds have the same owner filter. Fetch metadata once per feed
// without issuing a query per batch or exposing a different owner's rows.
func (s *Service) feedAssessments(ctx context.Context, owner string) (map[string]assessmentMeta, error) {
	rows, err := s.pool.Query(ctx, `SELECT id,to_char(assessment_date,'YYYY-MM-DD'),assessment_source
 FROM batches WHERE ($1::text='' OR owner_id=$1) AND (assessment_date IS NOT NULL OR assessment_source IS NOT NULL)`, owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byID := map[string]assessmentMeta{}
	for rows.Next() {
		var id string
		var m assessmentMeta
		if err := rows.Scan(&id, &m.AssessmentDate, &m.AssessmentSource); err != nil {
			return nil, err
		}
		byID[id] = m
	}
	return byID, rows.Err()
}
