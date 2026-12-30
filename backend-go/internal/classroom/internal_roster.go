package classroom

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/identity"
)

func rosterNames(ctx context.Context, q *sqlcgen.Queries, cid string) (map[string]bool, error) {
	students, err := q.ListClassStudentUsers(ctx, cid)
	if err != nil {
		return nil, err
	}
	names := make(map[string]bool, len(students))
	for _, student := range students {
		names[firstNonEmpty(student.DisplayName, student.Username)] = true
	}
	return names, nil
}

// A name identifies a roster entry within this class only. Never look up or link
// an existing login in a different class by the supplied name.
func (s *Service) previewInternalRoster(ctx context.Context, cid string, students []onboardStudent) ([]onboardResult, error) {
	existing, err := rosterNames(ctx, s.q, cid)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	rows := make([]onboardResult, len(students))
	for i, student := range students {
		name := strings.TrimSpace(student.DisplayName)
		students[i].DisplayName = name
		row := onboardResult{Status: "invalid"}
		switch {
		case !identity.ValidDisplayName(name):
			row.Reason = "姓名不能为空或超过 64 位"
		case student.Username != "" || student.Password != "":
			row.Reason = "内部名单只需填写姓名"
		case existing[name]:
			row.Status, row.Reason = "existing", "本班已有同名学生"
		case seen[name]:
			row.Status, row.Reason = "duplicate", "名单内重名，请在姓名后加学号区分"
		default:
			seen[name] = true
			row.Status = "new"
			row.Username = "roster_" + uuid.NewString()
		}
		rows[i] = row
	}
	return rows, nil
}
