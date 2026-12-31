package db

import (
	"strings"
	"testing"
)

// @regression HB-REG-REAL-E2E-20261229
func TestRollbackAcceptsFutureMigrationAndRejectsChangedChecksum(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := t.Context()
	if _, err := RunMigrations(ctx, pool); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE questions ADD COLUMN IF NOT EXISTS future_note text;
 INSERT INTO hongbi_migrations(name) VALUES('9999_additive_future')`); err != nil {
		t.Fatal(err)
	}
	if applied, err := RunMigrations(ctx, pool); err != nil || len(applied) != 0 {
		t.Fatal(applied, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE hongbi_migrations SET checksum='changed' WHERE name='0026_ai_usage_events'`); err != nil {
		t.Fatal(err)
	}
	if _, err := RunMigrations(ctx, pool); err == nil || !strings.Contains(err.Error(), "checksum") {
		t.Fatalf("checksum mismatch ignored: %v", err)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestQuestionRevisionBackfillAndTaxonomy(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := t.Context()
	if _, err := runMigrationsUpTo(ctx, pool, "0026_ai_usage_events"); err != nil {
		t.Fatal(err)
	}
	exec := func(query string) {
		t.Helper()
		if _, err := pool.Exec(ctx, query); err != nil {
			t.Fatal(err)
		}
	}
	check := func(query string) {
		t.Helper()
		var ok bool
		if err := pool.QueryRow(ctx, query).Scan(&ok); err != nil || !ok {
			t.Fatalf("%s: %v", query, err)
		}
	}
	exec(`INSERT INTO users(id,username,role,password_hash,prefs,created_at)
 VALUES('t','teacher27','teacher','fixture','{}',now());
 INSERT INTO questions(id,owner_id,stem_latex,figure_kind,figure_svg,figure_image_key,parts,
 knowledge_points,created_at,updated_at) VALUES
 ('q','t','原题','geometry','<svg><circle r="2"/></svg>','original.jpg',
 '[{"id":"p","figureSvg":"<svg><path/></svg>","figureImageKey":"part.jpg","structuredOptions":[
 {"key":"A","figureSvg":"<svg><path/></svg>","figureImageKey":"option.jpg"}]}]','["几何","圆"]',now(),now()),
 ('i','t','插图','illustration','<svg><path/></svg>','illustration.jpg','[]','[]',now(),now()),
 ('b','t','坏图','geometry','<svg><script/></svg>','bad.jpg','[]','[]',now(),now())`)
	if _, err := RunMigrations(ctx, pool); err != nil {
		t.Fatal(err)
	}
	check(`SELECT evidence_image_key='original.jpg' AND figure_image_key IS NULL AND figure_mode='svg'
 AND parts::text NOT LIKE '%jpg%' AND jsonb_array_length(topic_ids)=2
 AND (SELECT count(*) FROM question_figures WHERE question_id='q' AND kind='evidence_crop')=3
 AND (SELECT count(*) FROM question_taxonomy_links WHERE question_id='q' AND is_primary)=1
 FROM questions WHERE id='q'`)
	check(`SELECT count(*)=2 FROM questions WHERE id IN ('b','i') AND evidence_image_key IS NULL AND figure_image_key IS NOT NULL`)
	exec(`UPDATE questions SET stem_latex='新题', analysis_latex='圆心解析',pool_status='candidate',
 topic_ids=jsonb_build_array(topic_ids->1) WHERE id='q'`)
	check(`SELECT knowledge_points='["圆"]' AND (SELECT count(*) FROM question_revisions WHERE question_id='q')=2
 AND EXISTS(SELECT FROM question_revisions WHERE question_id='q' AND snapshot->>'stem_latex'='原题')
 AND EXISTS(SELECT FROM search_documents WHERE source_id='q' AND normalized_text LIKE '%新题%圆心解析%'
 AND facets->>'status'='candidate' AND facets->'topics'='["圆"]') FROM questions WHERE id='q'`)
	if _, err := pool.Exec(ctx, `UPDATE question_revisions SET snapshot='{}'`); err == nil {
		t.Fatal("revision was mutable")
	}
	exec(`INSERT INTO question_taxonomy_links(question_id,node_id) SELECT 'q',id FROM taxonomy_nodes WHERE name='几何'`)
	check(`SELECT knowledge_points='["圆","几何"]' FROM questions WHERE id='q'`)
	exec(`UPDATE questions SET pool_status='incomplete' WHERE id='q'`)
	check(`SELECT NOT EXISTS(SELECT FROM search_documents WHERE source_id='q')`)
	exec(`DELETE FROM questions WHERE id='q'`)
	check(`SELECT NOT EXISTS(SELECT FROM question_figures WHERE question_id='q')`)
}

// @regression HB-REG-REAL-E2E-20261229
func TestTaxonomyCascadeAndDeferredNodeDeletion(t *testing.T) {
	pool, _ := openEmptyPG16DB(t)
	ctx := t.Context()
	if _, err := RunMigrations(ctx, pool); err != nil {
		t.Fatal(err)
	}
	_, err := pool.Exec(ctx, `INSERT INTO users(id,username,role,password_hash,prefs,created_at)
 VALUES('owner','taxonomy_owner','teacher','fixture','{}',now());
 INSERT INTO questions(id,owner_id,stem_latex,knowledge_points,created_at,updated_at)
 VALUES('child','owner','圆周','["圆","几何"]',now(),now());`)
	if err != nil {
		t.Fatal(err)
	}
	var unpolluted bool
	if err := pool.QueryRow(ctx, `SELECT NOT EXISTS (SELECT FROM taxonomy_nodes WHERE owner_id='owner')
 AND topic_ids='[]'::jsonb FROM questions WHERE id='child'`).Scan(&unpolluted); err != nil || !unpolluted {
		t.Fatalf("expected AI knowledge_points write not to auto-create taxonomy_nodes: %v %v", unpolluted, err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO taxonomy_nodes(owner_id,name) VALUES('owner','圆'),('owner','几何');
 UPDATE taxonomy_nodes SET parent_id=(SELECT id FROM taxonomy_nodes WHERE name='几何') WHERE name='圆';
 UPDATE taxonomy_nodes SET name='圆形' WHERE name='圆';`)
	if err != nil {
		t.Fatal(err)
	}
	var renamed bool
	if err := pool.QueryRow(ctx, `SELECT knowledge_points='["圆形","几何"]' FROM questions WHERE id='child'`).Scan(&renamed); err != nil || !renamed {
		t.Fatal(renamed, err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `DELETE FROM taxonomy_nodes WHERE name='几何'`); err != nil {
		t.Fatalf("premature FK check: %v", err)
	}
	if err = tx.Commit(ctx); err == nil || !strings.Contains(err.Error(), "23503") {
		t.Fatalf("active node delete: %v", err)
	}
	if _, err = pool.Exec(ctx, `DELETE FROM users WHERE id='owner'`); err != nil {
		t.Fatal(err)
	}
	var empty bool
	if err := pool.QueryRow(ctx, `SELECT NOT EXISTS (SELECT FROM taxonomy_nodes) AND NOT EXISTS (SELECT FROM question_taxonomy_links)`).Scan(&empty); err != nil || !empty {
		t.Fatal(empty, err)
	}
}
