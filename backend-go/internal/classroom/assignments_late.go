package classroom

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type pgQueryer interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// evaluateDuePolicy implements unified server-clock deadline semantics (#109):
//   - dueAt == nil || !now.After(*dueAt) (before or exact deadline): allowed, isLate=false
//   - now.After(*dueAt) && !allowLate: rejected with HTTP 409
//   - now.After(*dueAt) && allowLate: allowed, isLate=true
func evaluateDuePolicy(now time.Time, dueAt *time.Time, allowLate bool) (bool, error) {
	if dueAt == nil || !now.After(*dueAt) {
		return false, nil
	}
	if !allowLate {
		return false, errConflict("作业已截止，无法继续提交")
	}
	return true, nil
}

func readAssignmentAllowLate(ctx context.Context, q pgQueryer, assignmentID string) (bool, error) {
	var allowLate bool
	err := q.QueryRow(ctx, `SELECT allow_late FROM assignments WHERE id = $1`, assignmentID).Scan(&allowLate)
	if err != nil {
		if db.IsNotFound(err) {
			return true, nil
		}
		return false, err
	}
	return allowLate, nil
}

func loadAssignmentsAllowLateMap(ctx context.Context, q pgQueryer, assignmentIDs []string) (map[string]bool, error) {
	out := make(map[string]bool, len(assignmentIDs))
	if len(assignmentIDs) == 0 {
		return out, nil
	}
	rows, err := q.Query(ctx, `SELECT id, allow_late FROM assignments WHERE id = ANY($1::text[])`, assignmentIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var allow bool
		if err := rows.Scan(&id, &allow); err != nil {
			return nil, err
		}
		out[id] = allow
	}
	return out, rows.Err()
}

func setAssignmentAllowLate(ctx context.Context, q pgQueryer, assignmentID string, allowLate bool) error {
	_, err := q.Exec(ctx, `UPDATE assignments SET allow_late = $2 WHERE id = $1`, assignmentID, allowLate)
	return err
}

func readAssignmentSubmissionIsLate(ctx context.Context, q pgQueryer, assignmentSubID string) (bool, error) {
	var isLate bool
	err := q.QueryRow(ctx, `SELECT is_late FROM assignment_submissions WHERE id = $1`, assignmentSubID).Scan(&isLate)
	if err != nil {
		if db.IsNotFound(err) {
			return false, nil
		}
		return false, err
	}
	return isLate, nil
}

func loadAssignmentSubmissionsIsLateMap(ctx context.Context, q pgQueryer, assignmentSubIDs []string) (map[string]bool, error) {
	out := make(map[string]bool, len(assignmentSubIDs))
	if len(assignmentSubIDs) == 0 {
		return out, nil
	}
	rows, err := q.Query(ctx, `SELECT id, is_late FROM assignment_submissions WHERE id = ANY($1::text[])`, assignmentSubIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var late bool
		if err := rows.Scan(&id, &late); err != nil {
			return nil, err
		}
		out[id] = late
	}
	return out, rows.Err()
}

func loadStudentAssignmentsLateState(ctx context.Context, q pgQueryer, studentID string, assignmentIDs []string) (map[string]bool, map[string]bool, error) {
	allowByAsgn, err := loadAssignmentsAllowLateMap(ctx, q, assignmentIDs)
	if err != nil {
		return nil, nil, err
	}
	lateByAsgn := make(map[string]bool, len(assignmentIDs))
	if len(assignmentIDs) == 0 {
		return allowByAsgn, lateByAsgn, nil
	}
	rows, err := q.Query(ctx, `
		SELECT assignment_id, is_late
		FROM assignment_submissions
		WHERE student_id = $1 AND assignment_id = ANY($2::text[])`,
		studentID, assignmentIDs,
	)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var aid string
		var late bool
		if err := rows.Scan(&aid, &late); err != nil {
			return nil, nil, err
		}
		lateByAsgn[aid] = late
	}
	return allowByAsgn, lateByAsgn, rows.Err()
}

func setAssignmentSubmissionIsLate(ctx context.Context, q pgQueryer, assignmentSubID string, isLate bool) error {
	_, err := q.Exec(ctx, `UPDATE assignment_submissions SET is_late = $2 WHERE id = $1`, assignmentSubID, isLate)
	return err
}

func setSubmissionIsLate(ctx context.Context, q pgQueryer, submissionID string, isLate bool) error {
	_, err := q.Exec(ctx, `UPDATE submissions SET is_late = $2 WHERE id = $1`, submissionID, isLate)
	return err
}
