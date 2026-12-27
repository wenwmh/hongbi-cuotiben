package exports

import (
	"context"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
)

func selectHistory(ctx context.Context, student string, req StudentMistakeExportRequest, rows []sqlcgen.ListMistakesByIDsRow) ([]sqlcgen.ListMistakesByIDsRow, []string, error) {
	if req.pool == nil {
		return nil, nil, errConflict("无法读取测评范围")
	}
	ids := make([]string, 0, len(rows))
	for _, r := range rows {
		if req.MatchMastery(r.Mastered) {
			ids = append(ids, r.ID)
		}
	}
	attempts, err := req.Student(ctx, req.pool, student, ids)
	if err != nil {
		return nil, nil, err
	}
	seen := map[string]bool{}
	var out []sqlcgen.ListMistakesByIDsRow
	var selected []string
	for _, r := range rows {
		for _, a := range attempts[r.ID] {
			if seen[a.Key()] {
				continue
			}
			seen[a.Key()] = true
			out = append(out, r)
			selected = append(selected, a.ResultID)
			if len(out) == maxWorksheetIDs {
				return out, selected, nil
			}
		}
	}
	if len(out) == 0 {
		return nil, nil, errConflict("该范围暂无可导出的错题")
	}
	return out, selected, nil
}
