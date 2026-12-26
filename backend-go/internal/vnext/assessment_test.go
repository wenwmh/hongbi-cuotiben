package vnext_test

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

func freeAssessment(t *testing.T, d database) {
	t.Helper()
	d.exec(t, `
        INSERT INTO assessments(tenant_id,assessment_id,owner_id,authorization_scope_id,scope_kind,class_id,term_id,
            category,delivery_mode,binding_mode,scoring_mode,collection_state)
        VALUES ('t','a','owner','c','class','c','term','homework','teacher_upload','free','mastery_only','open');
        INSERT INTO free_items(tenant_id,assessment_id,free_item_id,stem_latex) VALUES ('t','a','free','item');
        INSERT INTO assessment_items(tenant_id,assessment_id,assessment_item_id,order_index,binding_mode,free_item_id)
        VALUES ('t','a','slot',1,'free','free');
        INSERT INTO scoring_leaves VALUES ('t','a','slot','leaf','mastery_only',1,'standard',NULL,'unknown'),
            ('t','a','slot','leaf2','mastery_only',1,'standard',NULL,'unknown');
        INSERT INTO assessment_participants(tenant_id,assessment_id,participant_id,label,student_id)
        VALUES ('t','a','p','same','s'),('t','a','anon1','same',NULL),('t','a','anon2','same',NULL);
        INSERT INTO submissions(tenant_id,assessment_id,participant_id,attempt_id,attempt_no,run_id)
        SELECT 't','a',participant_id,participant_id||'-1',1,'run' FROM assessment_participants;
        UPDATE assessment_participants SET current_attempt_id=participant_id||'-1';
    `)
}

func TestPublishedDeliveryModeIsFrozen(t *testing.T) {
	d := setup(t)
	freeAssessment(t, d)
	d.rejects(t, "23514", "UPDATE assessments SET delivery_mode='online_submit' WHERE assessment_id='a'")
}

func TestAnonymousPages(t *testing.T) {
	d := setup(t)
	freeAssessment(t, d)
	d.rejects(t, "23505", "UPDATE assessment_participants SET student_id='s' WHERE participant_id='anon1'")
	d.rejects(t, "23503", "UPDATE assessment_participants SET current_attempt_id='anon2-1' WHERE participant_id='anon1'")
	d.rejects(t, "23514", "UPDATE submissions SET attempt_no=2")
	d.rejects(t, "23514", `INSERT INTO assessment_items(tenant_id,assessment_id,assessment_item_id,order_index,
        binding_mode,free_item_id,paper_item_id) VALUES ('t','a','other',2,'free','free','x')`)
	d.exec(t, `
        INSERT INTO document_pages(tenant_id,page_id,assessment_id,attempt_id,file_id,file_page,original_sha256,
            page_sha256,algorithm_version,width_px,height_px,logical_order)
        SELECT 't',attempt_id,'a',attempt_id,attempt_id,1,sha256(attempt_id::bytea),sha256('common'),'v1',20,10,1
            FROM submissions WHERE participant_id LIKE 'anon%';
        INSERT INTO document_pages(tenant_id,page_id,assessment_id,attempt_id,file_id,file_page,original_sha256,
            page_sha256,algorithm_version,width_px,height_px,logical_order)
        VALUES ('t','second','a','anon1-1','extra',1,sha256('extra'),sha256('extra'),'v1',20,10,2);
        UPDATE document_pages SET logical_order=3-logical_order WHERE attempt_id='anon1-1';
    `)
	d.rejects(t, "23514", "UPDATE document_pages SET page_id='replaced' WHERE page_id='second'")
	d.rejects(t, "23514", `INSERT INTO document_pages(tenant_id,page_id,file_id,file_page,original_sha256,page_sha256,
        algorithm_version,width_px,height_px,logical_order) VALUES ('t','bad','file',1,'short',sha256('a'),'v1',10,20,1)`)
	assessment := "a"
	duplicates, err := d.q.ListDuplicatePages(t.Context(), sqlcgen.ListDuplicatePagesParams{TenantID: "t", AssessmentID: &assessment})
	must(t, err)
	if len(duplicates) != 2 || duplicates[0].LogicalOrder != 2 || duplicates[0].PageID != "anon1-1" ||
		duplicates[1].ParticipantID != "anon2" {
		t.Fatal(duplicates)
	}
	d.count(t, "SELECT count(*) FROM submissions", 3)
}

func results(t *testing.T, d database) {
	t.Helper()
	freeAssessment(t, d)
	d.exec(t, `
        UPDATE submissions SET lifecycle_state='grading' WHERE participant_id='p';
        INSERT INTO question_results (tenant_id,assessment_id,result_id,attempt_id,assessment_item_id,
            scoring_leaf_id,outcome,evidence_revision,action,actor_id,request_id,reason)
        VALUES ('t','a','r','p-1','slot','leaf','wrong',1,'worker','owner','initial','test'),
            ('t','a','r2','p-1','slot','leaf2','wrong',1,'worker','owner','initial','test');
    `)
}

func TestTeacherLockUndoAndCards(t *testing.T) {
	d := setup(t)
	results(t, d)
	ctx := t.Context()
	d.rejects(t, "23514", "UPDATE question_results SET version=2, max_units=500,earned_units=0 WHERE result_id='r'")
	d.rejects(t, "23514", "INSERT INTO scoring_leaves VALUES ('t','a','slot','num','mastery_only',1,'rubric',100,'printed')")
	d.rejects(t, "23505", `INSERT INTO question_results (tenant_id,assessment_id,result_id,attempt_id,assessment_item_id,
        scoring_leaf_id,outcome,evidence_revision,action,actor_id,request_id,reason)
        VALUES ('t','a','rr','p-1','slot','leaf','wrong',1,'worker','owner','initial','test')`)
	card := `INSERT INTO decision_cards(tenant_id,card_id,domain,assessment_id,result_id,run_id,expected_version,dedup_key)
        VALUES ('t',$1,'review_result','a','r','run',1,$2)`
	d.exec(t, card, "card", "review")
	d.rejects(t, "23505", card, "duplicate", "review")
	request, teacher, choice := "decide", "owner", "patch"
	decision := sqlcgen.ResolveCardParams{TenantID: "t", CardID: "card", RunID: "run", ExpectedVersion: 1,
		RequestID: &request, DecidedBy: &teacher, Choice: &choice}
	_, err := d.q.ResolveCard(ctx, decision)
	requireCode(t, err, "23514")
	choice = "request_evidence"
	for _, want := range []int64{1, 0} {
		n, err := d.q.ResolveCard(ctx, decision)
		must(t, err)
		if n != want {
			t.Fatalf("decision affected %d", n)
		}
	}
	d.exec(t, card, "stale", "second")
	n, err := d.q.TeacherScore(ctx, sqlcgen.TeacherScoreParams{TenantID: "t", AssessmentID: "a", ResultID: "r",
		Version: 1, Outcome: "correct", ActorID: "owner", RequestID: "teacher", Reason: "corrected"})
	must(t, err)
	if n != 1 {
		t.Fatal("teacher score missing")
	}
	decision.CardID = "stale"
	request = "later"
	n, err = d.q.ResolveCard(ctx, decision)
	must(t, err)
	if n != 0 {
		t.Fatal("stale card executed")
	}
	n, err = d.q.WorkerScore(ctx, sqlcgen.WorkerScoreParams{TenantID: "t", AssessmentID: "a", ResultID: "r",
		Version: 2, Outcome: "wrong", ActorID: "owner", RequestID: "retry", Reason: "old job", RunID: "run"})
	must(t, err)
	if n != 0 {
		t.Fatal("worker overwrote teacher")
	}
	d.rejects(t, "23514", `UPDATE question_results SET version=3,action='worker',teacher_locked=false,
        request_id='bypass' WHERE result_id='r'`)
	d.Reset()
	for _, want := range []int64{1, 0} {
		n, err = d.q.UndoScore(ctx, sqlcgen.UndoScoreParams{TenantID: "t", AssessmentID: "a", ResultID: "r",
			Version: 2, ActorID: "owner", RequestID: "undo", Reason: "undo"})
		must(t, err)
		if n != want {
			t.Fatalf("undo affected %d", n)
		}
	}
	history, err := d.q.ResultHistory(ctx, sqlcgen.ResultHistoryParams{TenantID: "t", AssessmentID: "a", ResultID: "r"})
	must(t, err)
	if len(history) != 3 || !history[1].TeacherLocked || history[2].Outcome != "wrong" ||
		history[2].EarnedUnits != nil || *history[2].UndoVersion != 2 {
		t.Fatal(history)
	}
	d.rejects(t, "23514", "DELETE FROM result_events")
}

func TestReturnedMistakeLedger(t *testing.T) {
	d := setup(t)
	results(t, d)
	ctx := t.Context()
	d.exec(t, "UPDATE submissions SET lifecycle_state='graded' WHERE participant_id='p'")
	release := `INSERT INTO participant_returns(tenant_id,assessment_id,participant_id,return_no,attempt_id,student_id,input_revision)
        VALUES ('t','a','p',1,'p-1',$1,1)`
	d.rejects(t, "23514", release, "s2")
	d.exec(t, release, "s")
	one := int32(1)
	n, err := d.q.ActivateReturn(ctx, sqlcgen.ActivateReturnParams{TenantID: "t", AssessmentID: "a", ParticipantID: "p", CurrentReturnNo: &one})
	must(t, err)
	if n != 1 {
		t.Fatal("return missing")
	}
	d.exec(t, `INSERT INTO student_mistakes(tenant_id,mistake_id,authorization_scope_id,student_id,term_id,learning_item_id)
        VALUES ('t','m','c','s','term','free:free'),('t','other','c','s2','term','free:free')`)
	d.count(t, `SELECT count(*) FROM information_schema.columns WHERE table_name='student_mistakes'
        AND column_name NOT IN ('tenant_id','mistake_id','authorization_scope_id','student_id','term_id','learning_item_id','created_at')`, 0)
	event := `INSERT INTO student_mistake_occurrences(tenant_id,event_id,mistake_id,authorization_scope_id,student_id,term_id,
        learning_item_id,assessment_id,participant_id,return_no,attempt_id,assessment_item_id,result_id,result_version)
        VALUES ('t',$1,$2,'c','s','term','free:free','a','p',1,'p-1','slot',$3,1)`
	d.rejects(t, "23503", event, "cross", "other", "r")
	d.exec(t, event, "ev", "m", "r")
	d.rejects(t, "23505", event, "again", "m", "r2")
	d.rejects(t, "23503", "DELETE FROM student_mistakes WHERE mistake_id='m'")
	d.rejects(t, "23503", "DELETE FROM academic_terms")
	d.rejects(t, "23503", "DELETE FROM classes")
	d.rejects(t, "23503", "DELETE FROM users WHERE user_id='s'")
	for _, attempt := range []int32{2, 1} {
		must(t, d.q.RecordDrill(ctx, sqlcgen.RecordDrillParams{TenantID: "t", OriginMistakeID: "m", OriginEventID: "ev",
			TargetStudentID: "s", DrillAttempt: attempt, Mastered: attempt == 2}))
	}
	drill, err := d.q.LatestDrill(ctx, sqlcgen.LatestDrillParams{TenantID: "t", OriginMistakeID: "m"})
	must(t, err)
	if !drill.Mastered {
		t.Fatal("late callback replaced later drill")
	}
	key := sqlcgen.CountActiveMistakesParams{TenantID: "t", MistakeID: "m"}
	stats, err := d.q.CountActiveMistakes(ctx, key)
	must(t, err)
	if stats.WrongCount != 1 {
		t.Fatal(stats)
	}
	request := "reverse"
	for _, want := range []int64{1, 0} {
		n, err := d.q.ReverseMistake(ctx, sqlcgen.ReverseMistakeParams{TenantID: "t", EventID: "ev", ReversalRequestID: &request})
		must(t, err)
		if n != want {
			t.Fatalf("reversal affected %d", n)
		}
	}
	stats, err = d.q.CountActiveMistakes(ctx, key)
	must(t, err)
	if stats.WrongCount != 0 || stats.LastWrongAt.Valid {
		t.Fatal(stats)
	}
	d.count(t, "SELECT count(*) FROM drill_attempts", 2)
	d.count(t, "SELECT count(*) FROM student_mistake_occurrences", 1)
	auth := sqlcgen.GetAuthorizedReturnParams{TenantID: "t", AssessmentID: "a", StudentID: "s"}
	current, err := d.q.GetAuthorizedReturn(ctx, auth)
	must(t, err)
	if current.ShowAnswers {
		t.Fatal("unexpected answers")
	}
	d.exec(t, "UPDATE memberships SET valid_until=clock_timestamp()")
	if _, err = d.q.GetAuthorizedReturn(ctx, auth); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("revocation failed: %v", err)
	}
}

func TestGetMistakeByKeyAfterConflict(t *testing.T) {
	d := setup(t)
	ctx := t.Context()
	for _, id := range []string{"first", "retry"} {
		must(t, d.q.EnsureMistake(ctx, sqlcgen.EnsureMistakeParams{TenantID: "t", MistakeID: id,
			AuthorizationScopeID: "c", StudentID: "s", TermID: "term", LearningItemID: "free:item"}))
	}
	key := sqlcgen.GetMistakeByKeyParams{TenantID: "t", AuthorizationScopeID: "c", StudentID: "s",
		TermID: "term", LearningItemID: "free:item"}
	existing, err := d.q.GetMistakeByKey(ctx, key)
	must(t, err)
	if existing.MistakeID != "first" {
		t.Fatalf("unexpected mistake ID %q", existing.MistakeID)
	}
	key.AuthorizationScopeID = "offline"
	if _, err = d.q.GetMistakeByKey(ctx, key); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("lookup crossed authorization scopes: %v", err)
	}
}

func TestStaleReport(t *testing.T) {
	d := setup(t)
	freeAssessment(t, d)
	ctx := t.Context()
	d.exec(t, "UPDATE assessments SET collection_state='sealed'")
	n, err := d.q.StartReport(ctx, sqlcgen.StartReportParams{TenantID: "t", AssessmentID: "a", InputRevision: 1})
	must(t, err)
	if n != 1 {
		t.Fatal("report did not start")
	}
	_, err = d.q.InvalidateReport(ctx, sqlcgen.InvalidateReportParams{TenantID: "t", AssessmentID: "a", InputRevision: 1})
	must(t, err)
	n, err = d.q.StartReport(ctx, sqlcgen.StartReportParams{TenantID: "t", AssessmentID: "a", InputRevision: 2})
	must(t, err)
	if n != 1 {
		t.Fatal("updated report did not start")
	}
	for i, want := range []int64{0, 1, 0} {
		n, err = d.q.FinishReport(ctx, sqlcgen.FinishReportParams{TenantID: "t", AssessmentID: "a",
			InputRevision: []int64{1, 2, 2}[i], ReportKind: "class", Body: []byte("{}")})
		must(t, err)
		if n != want {
			t.Fatalf("report affected %d", n)
		}
	}
	d.count(t, "SELECT count(*) FROM report_snapshots", 1)
}

func TestReplaceAndWithdrawReturn(t *testing.T) {
	d := setup(t)
	results(t, d)
	ctx := t.Context()
	d.exec(t, "UPDATE submissions SET lifecycle_state='graded' WHERE participant_id='p'")
	for _, version := range []int32{1, 2} {
		must(t, d.q.RecordReturn(ctx, sqlcgen.RecordReturnParams{TenantID: "t", AssessmentID: "a", ParticipantID: "p",
			AttemptID: "p-1", StudentID: "s", InputRevision: 1, ReturnNo: version}))
		n, err := d.q.ActivateReturn(ctx, sqlcgen.ActivateReturnParams{TenantID: "t", AssessmentID: "a", ParticipantID: "p", CurrentReturnNo: &version})
		must(t, err)
		if n != 1 {
			t.Fatal("activation failed")
		}
		must(t, d.q.EnsureMistake(ctx, sqlcgen.EnsureMistakeParams{TenantID: "t", MistakeID: "m", AuthorizationScopeID: "c",
			StudentID: "s", TermID: "term", LearningItemID: "free:free"}))
		must(t, d.q.RecordMistake(ctx, sqlcgen.RecordMistakeParams{TenantID: "t", EventID: []string{"first", "second"}[version-1],
			MistakeID: "m", AuthorizationScopeID: "c", StudentID: "s", TermID: "term", LearningItemID: "free:free",
			AssessmentID: "a", ParticipantID: "p", ReturnNo: version, AttemptID: "p-1", AssessmentItemID: "slot", ResultID: "r", ResultVersion: 1}))
		d.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 1)
	}
	n, err := d.q.WithdrawReturn(ctx, sqlcgen.WithdrawReturnParams{TenantID: "t", AssessmentID: "a", ParticipantID: "p", ReturnNo: 2})
	must(t, err)
	if n != 1 {
		t.Fatal("withdrawal failed")
	}
	d.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NOT NULL", 2)
	d.count(t, "SELECT count(*) FROM returned_results", 4)
	d.rejects(t, "23514", "UPDATE assessment_participants SET current_return_no=1 WHERE participant_id='p'")
}

func TestPointsAndConcurrentScoreCAS(t *testing.T) {
	d := setup(t)
	d.exec(t, `
        INSERT INTO assessments(tenant_id,assessment_id,owner_id,authorization_scope_id,scope_kind,term_id,
            category,delivery_mode,binding_mode,scoring_mode,collection_state)
        VALUES ('t','a','owner','offline','offline','term','homework','teacher_upload','free','points','open');
        INSERT INTO free_items(tenant_id,assessment_id,free_item_id,stem_latex) VALUES ('t','a','free','item');
        INSERT INTO assessment_items(tenant_id,assessment_id,assessment_item_id,order_index,binding_mode,free_item_id)
        VALUES ('t','a','slot',1,'free','free');
        INSERT INTO scoring_leaves VALUES ('t','a','slot','leaf','points',1,'standard',125,'teacher_policy');
        INSERT INTO assessment_participants(tenant_id,assessment_id,participant_id,label) VALUES ('t','a','p','anon');
        INSERT INTO submissions(tenant_id,assessment_id,participant_id,attempt_id,attempt_no,run_id)
        VALUES ('t','a','p','attempt',1,'run');
        INSERT INTO question_results (tenant_id,assessment_id,result_id,attempt_id,assessment_item_id,
            scoring_leaf_id,outcome,max_units,earned_units,evidence_revision,action,actor_id,request_id,reason)
        VALUES ('t','a','r','attempt','slot','leaf','partial',125,50,1,'worker','owner','initial','test');
    `)
	d.rejects(t, "23514", "UPDATE question_results SET version=2,earned_units=126 WHERE result_id='r'")
	d.rejects(t, "23514", "UPDATE question_results SET version=2,max_units=150 WHERE result_id='r'")
	d.rejects(t, "23514", "UPDATE question_results SET version=2,outcome='unreadable',earned_units=0")
	ctx := t.Context()
	type update struct {
		n   int64
		err error
	}
	done := make(chan update, 2)
	for _, id := range []string{"teacher1", "teacher2"} {
		go func() {
			units := int32(75)
			n, err := d.q.TeacherScore(ctx, sqlcgen.TeacherScoreParams{TenantID: "t", AssessmentID: "a", ResultID: "r",
				Outcome: "partial", EarnedUnits: &units, Version: 1, ActorID: "owner", RequestID: id, Reason: "adjust"})
			done <- update{n, err}
		}()
	}
	first, second := <-done, <-done
	must(t, first.err)
	must(t, second.err)
	if first.n+second.n != 1 {
		t.Fatal("expected exactly one successful edit")
	}
	d.count(t, "SELECT count(*) FROM result_events", 2)
	d.count(t, "SELECT count(*) FROM question_results WHERE earned_units=75 AND teacher_locked", 1)
}
