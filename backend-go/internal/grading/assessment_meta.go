package grading

import (
	"context"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

type assessmentMeta struct {
	AssessmentDate   *string `json:"assessmentDate,omitempty"`
	AssessmentSource *string `json:"assessmentSource,omitempty"`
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
