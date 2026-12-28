package mistakes_test

import (
	"context"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes"
)

func TestManualIndexEnqueue(t *testing.T) {
	f := newMistakeFixture(t)
	f.seedUser("t1", "manual_index", "teacher", "StrongPass!1234")
	cookie := f.login("manual_index", "StrongPass!1234")
	ctx := context.Background()
	if _, err := f.pg.Pool.Exec(ctx, `UPDATE users SET prefs='{"embeddingMode":"provider"}' WHERE id='t1'`); err != nil {
		t.Fatal(err)
	}
	rec := f.doJSON("POST", "/mistakes", map[string]any{"title": "勾股定理", "stemLatex": "已知两个直角边求斜边"}, cookie)
	if rec.Code != 201 {
		t.Fatal(rec.Body.String())
	}
	m := decodeM[mistakes.MistakeView](t, rec)
	for i, patch := range []map[string]any{nil, {"stemLatex": "已知斜边求直角边"}, {"favorite": true}} {
		if patch != nil {
			res := f.doJSON("PATCH", "/mistakes/"+m.ID, patch, cookie)
			if res.Code != 200 {
				t.Fatal(res.Body.String())
			}
		}
		var count int
		err := f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='index_vectors' AND args->>'ownerId'='t1' AND args->'mistakeIds'->>0=$1`, m.ID).Scan(&count)
		if err != nil || count != min(2, i+1) {
			t.Fatalf("step %d jobs %d err %v", i, count, err)
		}
	}
}
