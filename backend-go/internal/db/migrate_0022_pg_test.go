package db

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestUpgrade0022LegacyPoolPG16(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := context.Background()
	if _, err := runMigrationsUpTo(ctx, pool, "0021_submission_asset_hashes"); err != nil {
		t.Fatal(err)
	}
	_, err := pool.Exec(ctx, `
 INSERT INTO users(id,username,role,password_hash,prefs,created_at) VALUES('t','legacy_t','teacher','fixture','{}',now());
 INSERT INTO classes(id,owner_id,name,code,created_at) VALUES('c','t','班级','102938',now());
 INSERT INTO papers(id,owner_id,title,source_files,status,created_at,updated_at) VALUES('p','t','原卷','[]','done',now(),now());
 INSERT INTO batches(id,owner_id,class_id,paper_id,title,created_at) VALUES('b','t','c','p','测评',now());
 INSERT INTO questions(id,owner_id,stem_latex,knowledge_points,created_at,updated_at)
 SELECT 'q-'||n,'t','原题'||n,'["函数","图像"]',now(),now() FROM generate_series(1,317) n;`)
	if err != nil {
		t.Fatal(err)
	}
	// Old traffic must keep running while a new instance attempts migration.
	reader, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Rollback(ctx)
	if _, err := reader.Exec(ctx, "SELECT id FROM questions LIMIT 1"); err != nil {
		t.Fatal(err)
	}
	bounded, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, err = RunMigrations(bounded, pool)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "55P03" {
		t.Fatalf("expected immediate lock conflict, got %v", err)
	}
	if _, err := reader.Exec(ctx, "LOCK TABLE batches, question_results IN ACCESS SHARE MODE NOWAIT"); err != nil {
		t.Fatalf("migration left other tables locked: %v", err)
	}
	if err := reader.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := RunMigrations(ctx, pool); err != nil {
		t.Fatal(err)
	}
	if next, err := RunMigrations(ctx, pool); err != nil || len(next) != 0 {
		t.Fatal(next, err)
	}
	var count int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM questions q
 JOIN users u ON u.id=q.owner_id JOIN batches b ON b.owner_id=u.id
 JOIN classes c ON c.id=b.class_id JOIN papers p ON p.id=b.paper_id
 WHERE q.knowledge_points->>0='函数' AND q.knowledge_points->>1='图像'
 AND q.stem_latex='原题'||substring(q.id FROM 3) AND q.difficulty IS NULL AND b.assessment_date IS NULL`).Scan(&count); err != nil || count != 317 {
		t.Fatalf("preserved %d/317: %v", count, err)
	}
}
