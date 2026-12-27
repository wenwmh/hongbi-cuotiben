package classroom_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestIssue178StudentOnboardingPG16(t *testing.T) {
	f := newClassroomFixture(t, false)
	now := time.Now().UTC()
	f.setClock(now)
	const strong = "StrongerPassword2026!"
	for _, name := range []string{"teacher_1", "teacher_2", "admin"} {
		role := "teacher"
		if name == "admin" {
			role = "admin"
		}
		f.seedUser(name, name, role, strong, false)
	}
	teacher := f.loginAs("teacher_1", strong)
	other := f.loginAs("teacher_2", strong)
	admin := f.loginAs("admin", strong)
	type body = map[string]any
	login := func(name, pass string) body { return body{"username": name, "password": pass} }
	post := func(path string, data body, c *http.Cookie, want int) string {
		t.Helper()
		rec := f.doJSON("POST", path, data, c, nil)
		if rec.Code != want {
			t.Fatalf("%s status %d want %d", path, rec.Code, want)
		}
		return rec.Body.String()
	}
	for _, role := range []string{"teacher", "admin"} {
		post("/api/admin/users", body{"username": "李禾", "password": "00123456", "role": role}, admin, 400)
	}
	single := body{"username": "李禾", "password": "00123456", "role": "student"}
	post("/api/admin/users", single, admin, 201)
	post("/api/admin/users", single, admin, 409)
	restricted := f.loginAs("李禾", "00123456")
	if !decodeRec[httpx.UserView](t, f.doJSON("GET", "/api/me", nil, restricted, nil)).MustChangePassword {
		t.Fatal("missing gate")
	}
	for _, path := range []string{"/api/student/assignments", "/api/student/mistakes", "/api/student/classes"} {
		if rec := f.doJSON("GET", path, nil, restricted, nil); rec.Code != 403 {
			t.Fatalf("gate %s %d", path, rec.Code)
		}
	}
	change := func(password string, want int) {
		rec := f.doJSON("PATCH", "/api/me/password", body{"oldPassword": "00123456", "newPassword": password}, restricted, nil)
		if rec.Code != want {
			t.Fatalf("password change %d", rec.Code)
		}
	}
	change("00001234", 400)
	change(strong, 200)
	post("/api/auth/login", login("李禾", "00123456"), nil, 401)
	normal := f.loginAs("李禾", strong)
	if rec := f.doJSON("GET", "/api/student/mistakes", nil, normal, nil); rec.Code != 200 {
		t.Fatalf("mistakes %d", rec.Code)
	}
	cls := decodeRec[classroom.ClassView](t, f.doJSON("POST", "/api/classes", body{"name": "一班"}, teacher, nil))
	roster := "/api/classes/" + cls.ID + "/students"
	path := roster + "/onboard"
	req := body{"preview": true, "students": []body{
		{"displayName": "李禾", "username": "00123", "password": "00123456"},
		{"displayName": "林小禾2"},
		{"displayName": "李禾"},
		{"displayName": "周明"}, {"displayName": "周明"},
		{"displayName": "教师", "username": "teacher_1", "password": "45923891"},
		{"displayName": "无效", "username": "bad!", "password": "45923891"},
	}}
	post(path, req, other, 403)
	post(path, req, normal, 403)
	post(path, body{"preview": false, "students": []body{{"displayName": "学员", "role": "admin"}}}, teacher, 400)
	preview := post(path, req, teacher, 200)
	if strings.Contains(preview, "00123456") || strings.Contains(preview, "45923891") || strings.Count(preview, `"status":"duplicate"`) != 2 || strings.Count(preview, `"status":"existing"`) != 2 {
		t.Fatal("preview classified incorrectly or leaked secrets")
	}
	req["preview"] = false
	result := post(path, req, teacher, 200)
	if strings.Count(result, `"status":"created"`) != 2 || strings.Count(result, "temporaryPassword") != 2 || strings.Contains(result, "45923891") {
		t.Fatal("creation results")
	}
	if again := post(path, req, teacher, 200); strings.Contains(again, "temporaryPassword") {
		t.Fatal("duplicate generated credentials")
	}
	post(roster+"/bulk", body{"usernames": []string{"李禾"}}, teacher, 200)
	post(roster+"/bulk", body{"usernames": []string{"周明", "周明"}}, teacher, 400)
	list := f.doJSON("GET", roster, nil, teacher, nil)
	students := decodeRec[[]classroom.UserView](t, list)
	if len(students) != 2 || strings.Contains(list.Body.String(), "00123456") {
		t.Fatal("roster isolation")
	}
	var sid string
	for _, student := range students {
		if student.Role != "student" {
			t.Fatal("role")
		}
		if student.Username == "00123" && student.DisplayName == "李禾" {
			sid = student.ID
		}
	}
	if sid == "" {
		t.Fatal("leading zero or name lost")
	}
	f.loginAs("teacher_1", strong)
	f.loginAs("李禾", strong)
	session := f.loginAs("00123", "00123456")
	reset := "/api/students/" + sid + "/temporary-password"
	data := body{"password": "12345678", "classId": cls.ID}
	post(reset, data, other, 403)
	post(reset, body{}, teacher, 403)
	post("/api/students/teacher_1/temporary-password", body{}, admin, 400)
	post(reset, data, teacher, 200)
	if rec := f.doJSON("GET", "/api/me", nil, session, nil); rec.Code != 401 {
		t.Fatal("session survived reset")
	}
	post("/api/auth/login", login("00123", "00123456"), nil, 401)
	f.loginAs("00123", "12345678")
	f.setClock(now.Add(8 * 24 * time.Hour))
	post("/api/auth/login", login("00123", "12345678"), nil, 401)
}

func TestIssue178ConcurrentCreateAndResetScopePG16(t *testing.T) {
	f := newClassroomFixture(t, false)
	const strong = "OwnerPassword!2026"
	f.seedUser("teacher", "owner178", "teacher", strong, false)
	teacher := f.loginAs("owner178", strong)
	class := decodeRec[classroom.ClassView](t, f.doJSON("POST", "/api/classes", map[string]string{"name": "二班"}, teacher, nil))
	path := "/api/classes/" + class.ID + "/students"
	input := map[string]any{"preview": false, "students": []map[string]string{
		{"displayName": "陈禾", "username": "00012"},
		{"displayName": "陈禾", "username": "A012"},
	}}
	responses := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() { responses <- f.doJSON("POST", path+"/onboard", input, teacher, nil) }()
	}
	secrets := map[string]bool{}
	created, skipped := 0, 0
	for range 2 {
		rec := <-responses
		if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("unexpected creation response %d", rec.Code)
		}
		for _, row := range decodeRec[[]struct{ Username, Status, TemporaryPassword string }](t, rec) {
			switch row.Status {
			case "created":
				if len(row.TemporaryPassword) != 8 || secrets[row.TemporaryPassword] {
					t.Fatal("generated passwords must be individual")
				}
				secrets[row.TemporaryPassword] = true
				created++
			case "existing":
				if row.TemporaryPassword != "" {
					t.Fatal("credential returned on conflict")
				}
				skipped++
			}
		}
	}
	if created != 2 || skipped != 2 {
		t.Fatalf("created %d skipped %d", created, skipped)
	}
	f.seedUser("prior", "prior_login", "student", strong, false)
	if rec := f.doJSON("POST", path, map[string]string{"studentId": "prior"}, teacher, nil); rec.Code != 200 {
		t.Fatalf("explicit link: %d", rec.Code)
	}
	if rec := f.doJSON("POST", "/api/students/prior/temporary-password", map[string]string{"classId": class.ID}, teacher, nil); rec.Code != 403 {
		t.Fatalf("link alone granted reset: %d", rec.Code)
	}
	f.loginAs("prior_login", strong)
}
