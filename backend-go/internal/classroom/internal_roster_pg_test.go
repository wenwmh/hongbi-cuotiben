package classroom_test

import (
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

// @invariant HB-INV-CLASSROOM-IMPORT
func TestInternalRosterClaimPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	const password = "TestRosterPassword2026!"
	f.seedUser("teacher", "roster_teacher", "teacher", password, false)
	cookie := f.loginAs("roster_teacher", password)
	type body = map[string]any
	previous := ""
	for _, name := range []string{"甲班", "乙班"} {
		room := decodeRec[classroom.ClassView](t, f.doJSON("POST", "/api/classes", body{"name": name}, cookie, nil))
		path := "/api/classes/" + room.ID + "/students"
		input := body{"preview": false, "internal": true, "students": []body{{"displayName": " 小明 "}, {"displayName": "小明"}}}
		for i := 0; i < 2; i++ {
			got := f.doJSON("POST", path+"/onboard", input, cookie, nil)
			if got.Code != 200 || strings.Contains(got.Body.String(), "temporaryPassword") || strings.Contains(got.Body.String(), "expiresAt") {
				t.Fatalf("internal onboarding: %d or unexpected login credentials", got.Code)
			}
		}
		students := decodeRec[[]classroom.UserView](t, f.doJSON("GET", path, nil, cookie, nil))
		if len(students) != 1 || students[0].DisplayName != "小明" || students[0].ID == previous {
			t.Fatal("expected a distinct student per class")
		}
		if students[0].AllowPasswordReset {
			t.Fatal("internal roster must not enable password resets")
		}
		previous = students[0].ID
	}
}
