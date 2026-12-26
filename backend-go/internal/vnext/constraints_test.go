package vnext_test

import (
	"testing"
	"time"
)

func TestTaxonomyIsolationAndConcurrentCycle(t *testing.T) {
	d := setup(t)
	d.rejects(t, "23503", "UPDATE taxonomy_nodes SET parent_id='n' WHERE node_id='x'")
	d.rejects(t, "23503", "UPDATE taxonomy_nodes SET parent_id='n' WHERE node_id='y'")
	d.rejects(t, "23503", `INSERT INTO taxonomy_nodes(tenant_id,node_id,scope_type,scope_id,subject,dimension,code,name,parent_id)
        VALUES ('other','cross','school','school','math','knowledge_point','cross','cross','n')`)
	d.rejects(t, "23514", "UPDATE taxonomy_nodes SET parent_id='n' WHERE node_id='n'")
	d.rejects(t, "23514", `UPDATE taxonomy_nodes SET parent_id=CASE node_id WHEN 'm' THEN 'n' ELSE 'm' END
        WHERE node_id IN ('n','m')`)

	ctx := t.Context()
	first, err := d.Begin(ctx)
	must(t, err)
	defer first.Rollback(ctx)
	_, err = first.Exec(ctx, "UPDATE taxonomy_nodes SET parent_id='m' WHERE node_id='n'")
	must(t, err)
	second, err := d.Acquire(ctx)
	must(t, err)
	defer second.Release()
	done := make(chan error, 1)
	go func() {
		_, err := second.Exec(ctx, "UPDATE taxonomy_nodes SET parent_id='n' WHERE node_id='m'")
		done <- err
	}()
	// Wait for the second connection to actually contend, without relying on timing.
	deadline := time.Now().Add(5 * time.Second)
	var blocked bool
	for !blocked && time.Now().Before(deadline) {
		err = first.QueryRow(ctx, "SELECT cardinality(pg_blocking_pids($1)) > 0", second.Conn().PgConn().PID()).Scan(&blocked)
		if err != nil {
			break
		}
		if !blocked {
			time.Sleep(5 * time.Millisecond)
		}
	}
	commitErr := first.Commit(ctx)
	secondErr := <-done
	must(t, err)
	must(t, commitErr)
	if !blocked {
		t.Fatal("second writer never contended on the tree")
	}
	requireCode(t, secondErr, "23514")
	d.rejects(t, "23503", "DELETE FROM taxonomy_nodes WHERE node_id='m'")
	d.count(t, "SELECT count(*) FROM taxonomy_nodes WHERE parent_id IS NOT NULL", 1)
}

func TestHalfOpenTermsAndMemberships(t *testing.T) {
	d := setup(t)
	term := `INSERT INTO academic_terms(tenant_id,term_id,calendar_id,granularity,code,starts_on,ends_on,is_current)
        VALUES ('t','q2','school','quarter','q2',$1,'2026-07-01',$2)`
	d.rejects(t, "23P01", term, "2026-03-31", false)
	d.rejects(t, "23505", term, "2026-04-01", true)
	d.exec(t, term, "2026-04-01", false)
	d.exec(t, `INSERT INTO academic_terms(tenant_id,term_id,calendar_id,granularity,code,starts_on,ends_on,is_current)
        VALUES ('t','spring','school','semester','spring','2026-01-01','2026-07-01',true)`)
	d.rejects(t, "23P01", `INSERT INTO memberships(tenant_id,class_id,user_id,role,valid_until)
        VALUES ('t','c','s','student',now()+interval '1 hour')`)
	d.exec(t, `
        UPDATE memberships SET valid_until=clock_timestamp(), member_version=member_version+1;
        INSERT INTO memberships(tenant_id,class_id,user_id,role,valid_from)
        SELECT tenant_id,class_id,user_id,role,valid_until FROM memberships;
    `)
	d.count(t, "SELECT count(*) FROM memberships WHERE valid_until IS NULL", 1)
	d.count(t, "SELECT count(*) FROM memberships WHERE member_version=2", 1)
}
