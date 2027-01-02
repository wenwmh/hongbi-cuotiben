package grading

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave5_PrelockBatchSyncHistoryExpansionPG(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}

	teacherID := "t-prelock-" + uuid.NewString()
	stu1ID := "s1-prelock-" + uuid.NewString()
	stu2ID := "s2-prelock-" + uuid.NewString()
	qExtra := "q-extra-" + uuid.NewString()
	bID := "b-prelock-" + uuid.NewString()
	subID := "sub-prelock-" + uuid.NewString()
	qrID := "qr-prelock-" + uuid.NewString()
	mHist := "m-a-hist-" + uuid.NewString()
	mSibling := "m-z-sib-" + uuid.NewString()

	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES
		($1,$1,'teacher','x','{}'::jsonb,now()),
		($2,$2,'student','x','{}'::jsonb,now()),
		($3,$3,'student','x','{}'::jsonb,now())`, teacherID, stu1ID, stu2ID)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ($1,$2,'verified','数学','written',10,'母题','42','official',$3,now(),now())`, qExtra, teacherID, "fp-"+qExtra)
	mustExec(`INSERT INTO batches (id, owner_id, title, published, show_answers, created_at) VALUES ($1,$2,'预锁测试批次',true,true,now())`, bID, teacherID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at)
		VALUES ($1,$2,$3,'卷1','[]'::jsonb,1,'done',0,10,now(),now())`, subID, bID, stu1ID)
	// qr has question_id = NULL, so only history_result_ids links it to mHist (which reveals qExtra).
	mustExec(`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, verdict, score, max_score, status, updated_at)
		VALUES ($1,$2,NULL,0,'1',1,'wrong',0,10,'ok',now())`, qrID, subID)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, question_id, history_result_ids, attempt_count, title, stem_latex, student_wrong_latex, created_at, updated_at) VALUES
		($1,$2,NULL,$4,jsonb_build_array($5::text),1,'历史错题','stem','w',now(),now()),
		($3,$6,NULL,$4,'[]'::jsonb,1,'同母题兄弟','stem','w',now(),now())`,
		mHist, stu1ID, mSibling, qExtra, qrID, stu2ID)

	tx, err := pg.Pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := sqlcgen.New(tx)
	sub, err := qtx.GetSubmissionByID(ctx, subID)
	if err != nil {
		t.Fatal(err)
	}
	qr, err := qtx.GetQuestionResultByID(ctx, qrID)
	if err != nil {
		t.Fatal(err)
	}
	stu2Sub := sqlcgen.Submission{ID: "sub-2", StudentID: &stu2ID}
	if err := prelockBatchSyncUsersAndMistakesTx(
		ctx, qtx, teacherID,
		[]sqlcgen.Submission{sub, stu2Sub},
		map[string][]sqlcgen.QuestionResult{sub.ID: {qr}},
		func(sqlcgen.Submission) bool { return true },
		nil,
	); err != nil {
		t.Fatalf("prelockBatchSyncUsersAndMistakesTx failed: %v", err)
	}

	// Second connection must hit 55P03 (lock_not_available) on BOTH mHist and mSibling!
	for _, mid := range []string{mHist, mSibling} {
		tx2, err := pg.Pool.BeginTx(ctx, pgx.TxOptions{})
		if err != nil {
			t.Fatal(err)
		}
		var got string
		err = tx2.QueryRow(ctx, `SELECT id FROM mistakes WHERE id=$1 FOR UPDATE NOWAIT`, mid).Scan(&got)
		_ = tx2.Rollback(ctx)
		if err == nil {
			t.Fatalf("expected mistake %s to be FOR UPDATE locked by prelockBatchSyncUsersAndMistakesTx", mid)
		}
	}
}
