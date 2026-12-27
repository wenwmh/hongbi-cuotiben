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
)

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
	name := "hongbi_vnext_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	ident := pgx.Identifier{name}.Sanitize()
	if _, err := f.pg.Pool.Exec(ctx, "CREATE DATABASE "+ident+" TEMPLATE template0"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := f.pg.Pool.Exec(context.Background(), "DROP DATABASE "+ident+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	})
	u, err := url.Parse(f.pg.DBURL)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	f.cfg.VNextDatabaseURL = u.String()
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
	conn, err := pgx.Connect(ctx, u.String())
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
	exec(`INSERT INTO tenants VALUES ('t','first'),('x','second');
 INSERT INTO users VALUES ('t','owner','teacher','teacher'),('t','s','student','student'),('x','other','teacher','other')`)
	srv, err := httpx.NewServer(httpx.ServerDeps{Config: f.cfg, Box: f.box, Pool: f.pg.Pool, VNext: v})
	if err != nil {
		t.Fatal(err)
	}
	defer httpx.CloseM2CHubs(srv)
	defer httpx.CloseM3BHubs(srv)
	local := *f
	local.server = srv
	f = &local
	f.seedUser("owner", "teacher4", "teacher", "TeacherPass!2026", false, time.Time{})
	f.seedUser("s", "student4", "student", "StudentPass!2026", false, time.Time{})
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
	exec("INSERT INTO users VALUES ('x','owner','teacher','duplicate')")
	check(teacher, "/vnext/library", 403)
	exec("UPDATE users SET role='teacher' WHERE user_id='s'")
	check(student, "/vnext/library", 403)
}
