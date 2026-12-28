package db

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestMigrate0025PreservesSourcesAndProjectsLabels(t *testing.T) {
	db, _ := openEmptyPG16DB(t)
	ctx := context.Background()
	if _, err := runMigrationsUpTo(ctx, db, "0024_search_index_failures"); err != nil {
		t.Fatal(err)
	}
	const diagram = `{"caption":"图注","title":"抛物线","points":[{"x":987654,"y":4321,"label":"焦点"}],
 "texts":["x²","准线",12345,{"text":"顶点","color":"orange"}],"internal":"secret"}`
	_, err := db.Exec(ctx, `INSERT INTO users(id,username,role,password_hash,prefs,created_at)
 VALUES('t','teacher25','teacher','fixture','{}',now())`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(ctx, `INSERT INTO questions(id,owner_id,stem_latex,figure_caption,diagram_spec,created_at,updated_at)
 VALUES('q','t','原题','示意图',$1,now(),now())`, diagram)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(ctx, `INSERT INTO mistakes(id,owner_id,title,stem_latex,created_at,updated_at)
 VALUES('m','t','错题','旧错题',now(),now());
 INSERT INTO papers(id,owner_id,title,source_files,status,created_at,updated_at)
 VALUES('p','t','原卷','[]','done',now(),now());
 INSERT INTO paper_items(id,paper_id,question_id,owner_id,order_index,no,max_score,created_at,updated_at)
 VALUES('i','p','q','t',0,'1',5,now(),now())`)
	if err != nil {
		t.Fatal(err)
	}

	writer, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback(ctx)
	if _, err := writer.Exec(ctx, "LOCK TABLE paper_items IN ROW EXCLUSIVE MODE"); err != nil {
		t.Fatal(err)
	}
	bounded, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, err = RunMigrations(bounded, db)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "55P03" {
		t.Fatalf("expected NOWAIT conflict: %v", err)
	}
	if err := writer.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	const name = "0025_search_documents_and_generations"
	for pass := 0; pass < 2; pass++ {
		if pass == 1 {
			// Replay the DDL itself, including triggers and the initial backfill.
			if _, err := db.Exec(ctx, "DELETE FROM hongbi_migrations WHERE name=$1", name); err != nil {
				t.Fatal(err)
			}
		}
		if applied, err := runMigrationsUpTo(ctx, db, name); err != nil || !slices.Equal(applied, []string{name}) {
			t.Fatal(applied, err)
		}
		var ok bool
		err = db.QueryRow(ctx, `SELECT q.diagram_spec=$1::jsonb AND q.stem_latex='原题' AND q.updated_at=q.created_at
   AND i.max_score=5 AND (SELECT count(*) FROM search_documents)=2
   AND EXISTS(SELECT 1 FROM search_documents WHERE kind='mistakes' AND source_id='m' AND normalized_text='旧错题')
   AND d.source_rev=1 AND d.diagram_text LIKE '%x²%'
   AND d.fts_vector @@ plainto_tsquery('simple','示意图 图注 抛物线 焦点 准线 顶点')
   AND d.math_keys=ARRAY['x^2'] AND d.normalized_text !~ '[a-wyzA-Z{}":]|987654|4321|12345'
   AND NOT d.fts_vector @@ to_tsquery('simple','caption | label | points | internal | secret | 987654')
   FROM questions q JOIN paper_items i ON i.question_id=q.id
   JOIN search_documents d ON d.source_id=q.id AND d.kind='questions' WHERE i.id='i'`, diagram).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("pass %d: lost source data or incorrect projection: %v", pass, err)
		}
	}
	if _, err := db.Exec(ctx, `UPDATE questions SET diagram_spec='{"labels":["新标签"]}' WHERE id='q'`); err != nil {
		t.Fatal(err)
	}
	var diagramText string
	if err := db.QueryRow(ctx, `SELECT diagram_text FROM search_documents WHERE source_id='q' AND source_rev=2`).Scan(&diagramText); err != nil || diagramText != "示意图 新标签" {
		t.Fatal(diagramText, err)
	}
}
