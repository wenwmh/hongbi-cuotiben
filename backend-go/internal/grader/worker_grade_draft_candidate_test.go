package grader

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// @regression HB-REG-REAL-E2E-20261229
func TestAutoDraftCandidateKeepsSlotWhenStemArrives(t *testing.T) {
	pg, owner := setupAnchorPriorityTest(t)
	id, _ := seedAnchorBatch(t, pg.Pool, owner, nil)
	ctx := t.Context()
	tx, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	q := sqlcgen.New(tx)
	stem := "求函数的零点"
	var slot string
	for _, excerpt := range []*string{nil, &stem} {
		batch, err := q.GetBatchByID(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		rows, err := ensureAutoDraftPaperTx(ctx, q, batch, nil, []GradedQuestion{{QuestionNo: "1", WrongExcerptLatex: excerpt}}, false, false)
		if err != nil {
			t.Fatal(err)
		}
		item := rows["1"]
		got, err := q.GetQuestionByID(ctx, item.QuestionID)
		if err != nil || got.PoolStatus != "candidate" || (slot != "" && slot != item.ID) ||
			(excerpt != nil && got.StemLatex != stem) {
			t.Fatalf("draft candidate: %v, slot=%s status=%s stem=%s", err, item.ID, got.PoolStatus, got.StemLatex)
		}
		slot = item.ID
	}
}
