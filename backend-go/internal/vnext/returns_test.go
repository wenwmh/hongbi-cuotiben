package vnext_test

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

func returnedParticipant(t *testing.T) database {
	t.Helper()
	d := setup(t)
	results(t, d)
	d.exec(t, `
        UPDATE submissions SET lifecycle_state='graded' WHERE participant_id='p';
        INSERT INTO submissions(tenant_id,assessment_id,participant_id,attempt_id,attempt_no,run_id)
        VALUES ('t','a','p','p-2',2,'run2');
        INSERT INTO participant_returns(tenant_id,assessment_id,participant_id,return_no,attempt_id,student_id,input_revision)
        VALUES ('t','a','p',1,'p-1','s',1), ('t','a','p',2,'p-1','s',1);
        UPDATE assessment_participants SET current_return_no=1 WHERE participant_id='p';
        INSERT INTO student_mistakes(tenant_id,mistake_id,authorization_scope_id,student_id,term_id,learning_item_id)
        VALUES ('t','m','c','s','term','free:free');
        INSERT INTO student_mistake_occurrences(tenant_id,event_id,mistake_id,authorization_scope_id,student_id,term_id,
            learning_item_id,assessment_id,participant_id,return_no,attempt_id,assessment_item_id,result_id,result_version)
        VALUES ('t','ev','m','c','s','term','free:free','a','p',1,'p-1','slot','r',1);
    `)
	return d
}

func TestParticipantChangesRequireReturnWithdrawal(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change string
	}{
		{"student", "student_id='s2'"},
		{"retirement", "retired_at=clock_timestamp()"},
		{"attempt", "current_attempt_id='p-2'"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := returnedParticipant(t)
			update := "UPDATE assessment_participants SET " + tc.change
			d.rejects(t, "23514", update+" WHERE participant_id='p'")
			d.count(t, "SELECT count(*) FROM participant_returns WHERE return_no=1 AND withdrawn_at IS NULL", 1)
			d.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 1)
			d.exec(t, update+", current_return_no=NULL WHERE participant_id='p'")
			d.count(t, "SELECT count(*) FROM participant_returns WHERE return_no=1 AND withdrawn_at IS NOT NULL", 1)
			d.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversal_request_id='retire:ev'", 1)
		})
	}
}

func TestSetCurrentAttemptRetiresOnlyChangedReturn(t *testing.T) {
	d := returnedParticipant(t)
	d.rejects(t, "23514", `UPDATE assessment_participants SET student_id='s2',current_return_no=2
        WHERE participant_id='p'`)
	old, next := "p-1", "p-2"
	change := sqlcgen.SetCurrentAttemptParams{TenantID: "t", AssessmentID: "a", ParticipantID: "p",
		PreviousAttemptID: &old, CurrentAttemptID: &old}
	n, err := d.q.SetCurrentAttempt(t.Context(), change)
	must(t, err)
	if n != 1 {
		t.Fatal("same attempt rejected")
	}
	d.count(t, "SELECT count(*) FROM assessment_participants WHERE current_return_no=1", 1)
	d.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 1)
	change.CurrentAttemptID = &next
	n, err = d.q.SetCurrentAttempt(t.Context(), change)
	must(t, err)
	if n != 1 {
		t.Fatal("attempt switch failed")
	}
	d.count(t, "SELECT count(*) FROM assessment_participants WHERE current_attempt_id='p-2' AND current_return_no IS NULL", 1)
	d.count(t, "SELECT count(*) FROM participant_returns WHERE return_no=1 AND withdrawn_at IS NOT NULL", 1)
	d.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NOT NULL", 1)
}

func TestWithdrawalFromOlderTransaction(t *testing.T) {
	d := setup(t)
	results(t, d)
	ctx := t.Context()
	d.exec(t, "UPDATE submissions SET lifecycle_state='graded' WHERE participant_id='p'")
	earlier, err := d.Begin(ctx)
	must(t, err)
	defer earlier.Rollback(ctx)

	// The pool must use a second connection while the earlier transaction is open.
	// A future timestamp also exercises clock skew without a timing-dependent sleep.
	d.exec(t, `INSERT INTO participant_returns(tenant_id,assessment_id,participant_id,return_no,attempt_id,student_id,input_revision,returned_at)
        VALUES ('t','a','p',1,'p-1','s',1,now()),
               ('t','a','p',2,'p-1','s',1,clock_timestamp()+interval '1 minute'),
               ('t','a','p',3,'p-1','s',1,clock_timestamp()+interval '1 minute');
        UPDATE assessment_participants SET current_return_no=3 WHERE participant_id='p'`)
	q := d.q.WithTx(earlier)
	for _, number := range []int32{1, 2} {
		n, err := q.WithdrawReturn(ctx, sqlcgen.WithdrawReturnParams{TenantID: "t", AssessmentID: "a", ParticipantID: "p", ReturnNo: number})
		must(t, err)
		if n != 1 {
			t.Fatalf("return %d was not withdrawn", number)
		}
	}
	_, err = earlier.Exec(ctx, "UPDATE assessment_participants SET current_return_no=NULL WHERE participant_id='p'")
	must(t, err)
	must(t, earlier.Commit(ctx))
	d.count(t, "SELECT count(*) FROM participant_returns WHERE withdrawn_at >= returned_at", 3)
	d.count(t, "SELECT count(*) FROM participant_returns WHERE return_no IN (2,3) AND withdrawn_at=returned_at", 2)
}
