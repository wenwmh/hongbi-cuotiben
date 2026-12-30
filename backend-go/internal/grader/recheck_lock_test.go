package grader

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

type lockTrace struct {
	sqlcgen.DBTX
	queries []string
}

func (trace *lockTrace) QueryRow(_ context.Context, query string, args ...any) pgx.Row {
	table := "submissions"
	if strings.Contains(query, "FROM batches") {
		table = "batches"
	}
	action := "read "
	if strings.Contains(query, "FOR UPDATE") {
		action = "lock "
	}
	trace.queries = append(trace.queries, action+table+" "+args[0].(string))
	return lockTraceRow(table)
}

type lockTraceRow string

func (table lockTraceRow) Scan(dest ...any) error {
	if table == "submissions" {
		*dest[1].(*string) = "b"
	}
	return nil
}

// @regression HB-REG-REAL-E2E-20261229
func TestRecheckLockOrder(t *testing.T) {
	trace := &lockTrace{}
	if _, err := lockSubmissionForWrite(t.Context(), sqlcgen.New(trace), "s"); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(trace.queries, ", "); got != "read submissions s, lock batches b, lock submissions s" {
		t.Fatal(got)
	}
}
