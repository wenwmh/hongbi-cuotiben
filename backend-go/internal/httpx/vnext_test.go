package httpx_test

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func newVNextDB(t *testing.T, pg *testpg.Harness) string {
	t.Helper()
	ctx := t.Context()
	name := "hongbi_vnext_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	ident := pgx.Identifier{name}.Sanitize()
	if _, err := pg.Pool.Exec(ctx, "CREATE DATABASE "+ident+" TEMPLATE template0"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := pg.Pool.Exec(context.Background(), "DROP DATABASE "+ident+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	})
	u, err := url.Parse(pg.DBURL)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	return u.String()
}

func TestVNextSessionBoundary(t *testing.T) {
	f := newFixture(t, nil)
	ctx := t.Context()
	if rec := f.do("GET", "/vnext/library", nil, nil, nil); rec.Code != 404 {
		t.Fatal(rec.Code)
	}
	f.cfg.VNextDatabaseURL = f.pg.DBURL
	if v, err := httpx.OpenVNext(ctx, f.cfg, nil); err == nil {
		v.Close()
		t.Fatal("accepted legacy database")
	}
	f.cfg.VNextDatabaseURL = newVNextDB(t, f.pg)
	v, err := httpx.OpenVNext(ctx, f.cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	v.Close()
	v, err = httpx.OpenVNext(ctx, f.cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	conn, err := pgx.Connect(ctx, f.cfg.VNextDatabaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	exec := func(sql string) {
		t.Helper()
		if _, err := conn.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	f.seedUser("blocked", "blocked4", "student", "BlockedPass!2026", true, time.Time{})
	f.seedUser("owner", "teacher4", "teacher", "TeacherPass!2026", false, time.Time{})
	f.seedUser("a4", "admin4", "admin", "TeacherPass!2026", false, time.Time{})
	f.seedUser("s", "student4", "student", "StudentPass!2026", false, time.Time{})
	if _, err = f.pg.Pool.Exec(ctx, `INSERT INTO classes VALUES('c','owner','一班','123456',now());
 INSERT INTO memberships VALUES('m','c','s',now())`); err != nil {
		t.Fatal(err)
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{Config: f.cfg, Box: f.box, Pool: f.pg.Pool, VNext: v})
	if err != nil {
		t.Fatal(err)
	}
	defer httpx.CloseM2CHubs(srv)
	defer httpx.CloseM3BHubs(srv)
	local := *f
	local.server = srv
	f = &local
	var ready bool
	if err := conn.QueryRow(ctx, `SELECT (SELECT count(*) FROM users WHERE user_id IN ('owner','a4','s') AND disabled_at IS NULL)=3
 AND EXISTS(SELECT FROM users WHERE user_id='blocked' AND disabled_at IS NOT NULL)
 AND EXISTS(SELECT FROM academic_terms WHERE is_current AND term_id=to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-"Q"Q'))`).Scan(&ready); err != nil || !ready {
		t.Fatalf("startup bridge: %v %v", ready, err)
	}
	f.seedUser("late", "late4", "teacher", "TeacherPass!2026", false, time.Time{})
	admin := f.loginAs("admin4", "TeacherPass!2026")
	late := f.loginAs("late4", "TeacherPass!2026")
	teacher := f.loginAs("teacher4", "TeacherPass!2026")
	student := f.loginAs("student4", "StudentPass!2026")
	check := func(cookie *http.Cookie, path string, status int) {
		t.Helper()
		rec := f.do("GET", path, nil, cookie, map[string]string{"X-Tenant-ID": "x", "X-User-ID": "other"})
		if rec.Code != status {
			t.Fatalf("%s: %d %s", path, rec.Code, rec.Body.String())
		}
	}
	check(nil, "/vnext/library", 401)
	check(student, "/vnext/library", 403)
	check(student, "/vnext/student/mistakes", 200)
	check(teacher, "/vnext/student/mistakes", 403)
	check(teacher, "/vnext/library", 200)
	check(teacher, "/health", 200)
	for _, cookie := range []*http.Cookie{teacher, admin, late} {
		for _, path := range []string{"/vnext/assessments", "/vnext/library", "/vnext/mistakes/hub"} {
			check(cookie, path, 200)
		}
	}
	check(student, "/vnext/assessments", 403)
	var term string
	if err := conn.QueryRow(ctx, `SELECT term_id FROM academic_terms WHERE is_current AND
 (SELECT count(*) FROM academic_terms)=2 AND (SELECT count(*) FROM memberships WHERE valid_until IS NULL)=1`).Scan(&term); err != nil {
		t.Fatal(err)
	}
	for _, class := range []string{"", "c"} {
		body := map[string]string{"id": "test" + class, "title": "随堂练习", "term_id": term, "class_id": class, "category": "homework"}
		rec := f.do("POST", "/vnext/assessments", body, teacher, nil)
		if rec.Code != 200 {
			t.Fatal(rec.Code, rec.Body.String())
		}
		check(teacher, "/vnext/assessments/test"+class+"/workspace", 200)
	}
	testFirstSubmission(t, f, teacher)
	for _, cookie := range []*http.Cookie{teacher, admin} {
		rec := f.do("GET", "/vnext/assessments", nil, cookie, nil)
		if strings.Contains(rec.Body.String(), "随堂练习") != (cookie == teacher) {
			t.Fatal(rec.Body.String())
		}
	}
	if _, err = f.pg.Pool.Exec(ctx, "DELETE FROM memberships WHERE id='m'"); err != nil {
		t.Fatal(err)
	}
	check(student, "/vnext/student/mistakes", 200)
	if err := conn.QueryRow(ctx, `SELECT NOT EXISTS(SELECT FROM memberships WHERE valid_until IS NULL)`).Scan(&ready); err != nil || !ready {
		t.Fatalf("membership retirement: %v %v", ready, err)
	}
	exec("INSERT INTO tenants VALUES ('x','second')")
	check(teacher, "/vnext/library", 403)
	check(admin, "/vnext/assessments", 403)
	check(student, "/vnext/student/mistakes", 403)
}

func testFirstSubmission(t *testing.T, f *apiFixture, teacher *http.Cookie) {
	t.Helper()
	const base = "/vnext/assessments/testc/"
	post := func(path string, body map[string]any) {
		t.Helper()
		body["request_id"] = path
		rec := f.do("POST", base+path, body, teacher, nil)
		if rec.Code != 200 {
			t.Fatalf("%s: %d %s", path, rec.Code, rec.Body.String())
		}
	}
	post("participants", map[string]any{"participant_id": "p", "student_id": "s", "label": "student4"})
	post("submissions", map[string]any{"participant_id": "p", "pages": [][]byte{makeSmallValidPNG(t)}})
	post("collection", map[string]any{"input_revision": 4, "state": "sealed"})
	rec := f.do("GET", base+"workspace", nil, teacher, nil)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"grading"`) {
		t.Fatal(rec.Body.String())
	}
	rec = f.do("GET", "/vnext/assessments", nil, teacher, nil)
	if !strings.Contains(rec.Body.String(), `"submission_count":1`) || !strings.Contains(rec.Body.String(), `"class_name":"一班"`) {
		t.Fatal(rec.Body.String())
	}
}
