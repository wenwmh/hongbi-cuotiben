package grader_test

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// @regression HB-REG-REAL-E2E-20261229
func TestRegradeRetainsTeacherEvidenceAfterMistakeRemoval(t *testing.T) {
	env := setupPGEnv(t)
	ctx := t.Context()
	owner, _ := seedUserAndSession(t, env, "evidence_teacher", "teacher")
	const crop = "questions/q/figures/crop.png"
	const orphan = "questions/q/figures/unused.png"
	for _, key := range []string{crop, orphan} {
		if err := env.store.Put(ctx, key, []byte("image")); err != nil {
			t.Fatal(err)
		}
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO questions(id,owner_id,stem_latex,figure_kind,figure_image_key,created_at,updated_at)
 VALUES ('q',$1,'求面积','geometry',$2,now(),now())`, owner, crop)
	exec(`INSERT INTO batches(id,owner_id,title,created_at) VALUES ('b',$1,'批改',now())`, owner)
	exec(`INSERT INTO submissions(id,batch_id,label,source_files,status,created_at,updated_at)
 VALUES ('s','b','练习','[]','done',now(),now())`)
	exec(`INSERT INTO question_results(id,submission_id,question_id,order_index,question_no,verdict,max_score,status,updated_at)
 VALUES ('r','s','q',0,'1','wrong',5,'ok',now())`)
	exec(`INSERT INTO mistakes(id,owner_id,question_result_id,question_id,title,stem_latex,figure_image_key,created_at,updated_at)
 VALUES ('m',$1,'r','q','错题','求面积',$2,now(),now())`, owner, crop)
	exec(`UPDATE questions SET figure_svg='<svg><circle r="5"/></svg>' WHERE id='q'`)
	var out *grader.SyncMistakeOut
	err := pgx.BeginFunc(ctx, env.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE question_results SET verdict='correct' WHERE id='r'`); err != nil {
			return err
		}
		var err error
		out, err = grader.SyncMistakeTx(ctx, sqlcgen.New(tx), owner, sqlcgen.QuestionResult{ID: "r", Verdict: "correct"}, nil, false, nil, false)
		return err
	})
	if err != nil || len(out.RetiredFigureKeys) != 1 || out.RetiredFigureKeys[0] != crop {
		t.Fatalf("retired keys: %+v %v", out, err)
	}
	var retained bool
	err = env.pool.QueryRow(ctx, `SELECT figure_image_key IS NULL AND evidence_image_key=$1
 AND NOT EXISTS (SELECT FROM mistakes WHERE id='m') FROM questions WHERE id='q'`, crop).Scan(&retained)
	if err != nil || !retained {
		t.Fatalf("evidence separation: %v", err)
	}
	guarded := db.ProtectStorage(env.pool, env.store)
	grader.CleanupRetiredAssets(ctx, env.pool, guarded, out.RetiredFigureKeys, []string{orphan})
	if err := guarded.Delete(ctx, crop); err != nil {
		t.Fatal(err)
	}
	if _, err := env.store.Get(ctx, crop, 1024); err != nil {
		t.Fatal(err)
	}
	if _, err := env.store.Get(ctx, orphan, 1024); !errors.Is(err, storage.ErrNotFound) {
		t.Fatalf("orphan cleanup: %v", err)
	}
}
