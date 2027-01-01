package grading_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
)

type duplicateGroupResponse struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Entries []struct {
		SubmissionID string `json:"submissionId"`
		StudentID    string `json:"studentId"`
		StudentName  string `json:"studentName"`
		Label        string `json:"label"`
		PageIndex    int    `json:"pageIndex"`
		SHA256Prefix string `json:"sha256Prefix"`
	} `json:"entries"`
}

func TestPGSubmissionAssetDuplicatePagesEndToEnd(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, teacherCookie := env.createUserSession("dup-teacher", "teacher")
	classID := uuid.NewString()
	batchID := uuid.NewString()
	_, err := env.pool.Exec(ctx,
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'重复页班','610001',now())`,
		classID, teacherID,
	)
	if err != nil {
		t.Fatalf("insert class: %v", err)
	}
	_, err = env.pool.Exec(ctx,
		`INSERT INTO batches (id, owner_id, title, class_id, reference_text, reference_files, instructions, created_at)
		 VALUES ($1,$2,'周六真实作业',$3,'','[]'::jsonb,'',now())`,
		batchID, teacherID, classID,
	)
	if err != nil {
		t.Fatalf("insert batch: %v", err)
	}
	if groups := fetchDuplicateGroups(t, env, teacherCookie, batchID); len(groups) != 0 {
		t.Fatalf("historical batch without hashes should return empty groups, got %+v", groups)
	}

	student1, _ := env.createUserSession("dup-stu-a", "student")
	student2, _ := env.createUserSession("dup-stu-b", "student")
	student3, _ := env.createUserSession("dup-stu-c", "student")
	student4, _ := env.createUserSession("dup-stu-d", "student")
	for _, studentID := range []string{student1, student2, student3, student4} {
		_, err = env.pool.Exec(ctx,
			`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now())`,
			uuid.NewString(), classID, studentID,
		)
		if err != nil {
			t.Fatalf("insert membership: %v", err)
		}
	}

	imageX := append(append([]byte{}, sampleJPEGBytes...), 1)
	imageY := append(append([]byte{}, sampleJPEGBytes...), 2)
	imageZ := append(append([]byte{}, sampleJPEGBytes...), 3)
	imageW := append(append([]byte{}, sampleJPEGBytes...), 4)
	imageUnique := append(append([]byte{}, sampleJPEGBytes...), 9)
	hashX := sha256Hex(imageX)

	fullA := createJSONSubmission(t, env, teacherCookie, batchID, student1, "学生甲", [][]byte{imageX, imageY}, uuid.NewString(), false)
	fullB := createJSONSubmission(t, env, teacherCookie, batchID, student2, "学生乙", [][]byte{imageX, imageY}, uuid.NewString(), false)
	partialReqID := uuid.NewString()
	partialC := createJSONSubmission(t, env, teacherCookie, batchID, student3, "学生丙", [][]byte{imageX, imageZ, imageW}, partialReqID, false)

	groups := fetchDuplicateGroups(t, env, teacherCookie, batchID)
	if len(groups) != 2 {
		t.Fatalf("expected 1 full + 1 partial duplicate group, got %d: %+v", len(groups), groups)
	}
	fullGroups, partialGroups := 0, 0
	var fullGroup, partialGroup duplicateGroupResponse
	for _, group := range groups {
		switch group.Kind {
		case "full_duplicate":
			fullGroups++
			fullGroup = group
		case "partial_duplicate":
			partialGroups++
			partialGroup = group
		}
	}
	if fullGroups != 1 || partialGroups != 1 {
		t.Fatalf("duplicate kinds = full:%d partial:%d, want 1/1", fullGroups, partialGroups)
	}
	if len(fullGroup.Entries) != 4 {
		t.Fatalf("full group entries=%d, want 4 pages across 2 submissions", len(fullGroup.Entries))
	}
	fullSubIDs := map[string]bool{}
	for _, entry := range fullGroup.Entries {
		fullSubIDs[entry.SubmissionID] = true
		wantName := map[string]string{student1: "学生甲", student2: "学生乙"}[entry.StudentID]
		if entry.StudentName != wantName || entry.Label != wantName {
			t.Fatalf("full entry=%+v, want studentName/label %q", entry, wantName)
		}
		if entry.SHA256Prefix != hashX[:12] && entry.PageIndex == 1 {
			t.Fatalf("page 1 sha prefix=%q, want %q", entry.SHA256Prefix, hashX[:12])
		}
	}
	if !fullSubIDs[fullA] || !fullSubIDs[fullB] || len(fullSubIDs) != 2 {
		t.Fatalf("full group submissions=%v, want %s and %s", fullSubIDs, fullA, fullB)
	}
	if len(partialGroup.Entries) != 3 {
		t.Fatalf("partial group entries=%d, want 3", len(partialGroup.Entries))
	}
	for _, entry := range partialGroup.Entries {
		if entry.PageIndex != 1 || entry.SHA256Prefix != hashX[:12] {
			t.Fatalf("partial entry=%+v, want page 1 / %s", entry, hashX[:12])
		}
	}

	// The UI now sends pageOrderConfirmed; legacy request fingerprints must remain replay-compatible.
	replayed := createJSONSubmissionBody(t, env, teacherCookie, batchID, student3, "学生丙", [][]byte{imageX, imageZ, imageW}, partialReqID, true)
	if replayed != partialC {
		t.Fatalf("idempotent replay id=%q, want %q", replayed, partialC)
	}
	var partialRows int
	if err := env.pool.QueryRow(ctx,
		`SELECT count(*) FROM submission_asset_hashes WHERE submission_id=$1`, partialC,
	).Scan(&partialRows); err != nil || partialRows != 3 {
		t.Fatalf("idempotent replay hash rows=%d err=%v, want 3", partialRows, err)
	}
	afterReplay := fetchDuplicateGroups(t, env, teacherCookie, batchID)
	if len(afterReplay) != 2 || countEntries(afterReplay, partialC) != 1 {
		t.Fatalf("idempotent replay must not self-duplicate: groups=%+v", afterReplay)
	}

	// Distinct submissions should be checked even when the same student owns both (e.g. legacy DB rows).
	sameA := createJSONSubmission(t, env, teacherCookie, batchID, student4, "学生丁", [][]byte{imageUnique}, uuid.NewString(), false)
	sameB := createJSONSubmission(t, env, teacherCookie, batchID, "", "学生丁", [][]byte{imageUnique}, uuid.NewString(), false)
	if _, err := env.pool.Exec(ctx, `UPDATE submissions SET student_id=$2 WHERE id=$1`, sameB, student4); err != nil {
		t.Fatalf("assign legacy duplicate student: %v", err)
	}
	groups = fetchDuplicateGroups(t, env, teacherCookie, batchID)
	if countEntries(groups, sameA) != 1 || countEntries(groups, sameB) != 1 {
		t.Fatalf("missing same-student duplicates: %+v", groups)
	}

	_, _ = env.pool.Exec(ctx, `UPDATE submissions SET status='failed' WHERE id=$1`, partialC)
	rrDelete := env.doJSON(http.MethodDelete, "/api/submissions/"+partialC, teacherCookie, nil)
	if rrDelete.Code != http.StatusNoContent {
		t.Fatalf("delete submission = %d %s", rrDelete.Code, rrDelete.Body.String())
	}
	var remaining int
	if err := env.pool.QueryRow(ctx,
		`SELECT count(*) FROM submission_asset_hashes WHERE submission_id=$1`, partialC,
	).Scan(&remaining); err != nil || remaining != 0 {
		t.Fatalf("hash rows after submission delete=%d err=%v, want 0", remaining, err)
	}

	// Direct DB deletion must also cascade through the FK, independent of handler cleanup.
	directSub := createJSONSubmission(
		t, env, teacherCookie, batchID, "", "学生甲补",
		[][]byte{imageX, imageY}, uuid.NewString(), false,
	)
	_, err = env.pool.Exec(ctx, `DELETE FROM submissions WHERE id=$1`, directSub)
	if err != nil {
		t.Fatalf("direct delete submission: %v", err)
	}
	var directRemaining int
	if err := env.pool.QueryRow(ctx,
		`SELECT count(*) FROM submission_asset_hashes WHERE submission_id=$1`, directSub,
	).Scan(&directRemaining); err != nil || directRemaining != 0 {
		t.Fatalf("hash rows after direct submission delete=%d err=%v, want 0", directRemaining, err)
	}
	if err := env.pool.QueryRow(ctx,
		`SELECT count(*) FROM submission_asset_hashes WHERE batch_id=$1`, batchID,
	).Scan(&remaining); err != nil || remaining == 0 {
		t.Fatalf("remaining batch hash rows=%d err=%v, want nonzero before batch delete", remaining, err)
	}
	_, err = env.pool.Exec(ctx, `DELETE FROM batches WHERE id=$1`, batchID)
	if err != nil {
		t.Fatalf("direct delete batch: %v", err)
	}
	if err := env.pool.QueryRow(ctx,
		`SELECT count(*) FROM submission_asset_hashes WHERE batch_id=$1`, batchID,
	).Scan(&remaining); err != nil || remaining != 0 {
		t.Fatalf("hash rows after batch delete=%d err=%v, want 0", remaining, err)
	}
}

func createJSONSubmission(
	t *testing.T,
	env *testEnv,
	cookie *http.Cookie,
	batchID, studentID, label string,
	images [][]byte,
	requestID string,
	orderConfirmed bool,
) string {
	t.Helper()
	return createJSONSubmissionBody(t, env, cookie, batchID, studentID, label, images, requestID, orderConfirmed)
}

func seedDuplicatePageBatch(t *testing.T, env *testEnv, teacherID string) (string, string, string) {
	t.Helper()
	ctx := t.Context()
	classID := uuid.NewString()
	batchID := uuid.NewString()
	if _, err := env.pool.Exec(ctx,
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'重复页班','610002',now())`,
		classID, teacherID,
	); err != nil {
		t.Fatalf("insert class: %v", err)
	}
	if _, err := env.pool.Exec(ctx,
		`INSERT INTO batches (id, owner_id, title, class_id, reference_text, reference_files, instructions, created_at)
		 VALUES ($1,$2,'重复页检测',$3,'','[]'::jsonb,'',now())`,
		batchID, teacherID, classID,
	); err != nil {
		t.Fatalf("insert batch: %v", err)
	}
	student1, _ := env.createUserSession("dup-stu-a", "student")
	student2, _ := env.createUserSession("dup-stu-b", "student")
	for _, studentID := range []string{student1, student2} {
		if _, err := env.pool.Exec(ctx,
			`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now())`,
			uuid.NewString(), classID, studentID,
		); err != nil {
			t.Fatalf("insert membership: %v", err)
		}
	}
	return batchID, student1, student2
}

// @regression HB-REG-REAL-E2E-20261229
func TestPGDuplicatePagesIncludeUnassignedSubmissions(t *testing.T) {
	env := newTestEnv(t)
	teacherID, cookie := env.createUserSession("dup-free-teacher", "teacher")
	batchID, student1, student2 := seedDuplicatePageBatch(t, env, teacherID)
	upload := func(studentID, label string) string {
		t.Helper()
		return createJSONSubmission(t, env, cookie, batchID, studentID, label, [][]byte{sampleJPEGBytes}, uuid.NewString(), false)
	}
	freeA := upload("", "自由直批甲")
	rejected := env.doJSON("POST", "/api/batches/"+batchID+"/submissions", cookie, map[string]any{
		"label": "自由直批乙", "files": []map[string]string{{"name": "scan.jpg", "mime": "image/jpeg", "data": base64.StdEncoding.EncodeToString(sampleJPEGBytes)}},
	})
	if rejected.Code != 409 || !strings.Contains(rejected.Body.String(), "跨学生重复原卷：") ||
		!strings.Contains(rejected.Body.String(), "自由直批甲（第 1 页）") {
		t.Fatalf("anonymous duplicate: %d %s", rejected.Code, rejected.Body)
	}
	freeB := upload("", "自由直批乙")
	var unassigned int
	if err := env.pool.QueryRow(t.Context(),
		`SELECT count(DISTINCT s.id) FROM submissions s
		 JOIN submission_asset_hashes h ON h.submission_id = s.id
		 WHERE s.id IN ($1, $2) AND s.student_id IS NULL AND h.sha256 = $3`,
		freeA, freeB, sha256Hex(sampleJPEGBytes),
	).Scan(&unassigned); err != nil || unassigned != 2 {
		t.Fatalf("unassigned submissions with matching hashes=%d err=%v, want 2", unassigned, err)
	}
	assertSinglePageDuplicate(t, fetchDuplicateGroups(t, env, cookie, batchID), freeA, freeB, sha256Hex(sampleJPEGBytes))
	subA := upload(student1, "学生甲")
	subB := upload(student2, "学生乙")
	groups := fetchDuplicateGroups(t, env, cookie, batchID)
	for _, id := range []string{freeA, freeB, subA, subB} {
		if len(groups) != 1 || countEntries(groups, id) != 1 {
			t.Fatalf("missing mixed duplicate: %+v", groups)
		}
	}
}

func TestPGRunSubmissionReplacesAssetHashes(t *testing.T) {
	for _, format := range []string{"json", "multipart"} {
		t.Run(format, func(t *testing.T) {
			env := newTestEnv(t)
			teacherID, cookie := env.createUserSession("dup-run-teacher", "teacher")
			batchID, student1, student2 := seedDuplicatePageBatch(t, env, teacherID)
			oldSecond := append(slices.Clone(sampleJPEGBytes), 1)
			replacement := append(slices.Clone(sampleJPEGBytes), 2)
			subID := createJSONSubmission(t, env, cookie, batchID, student1, "学生甲",
				[][]byte{sampleJPEGBytes, oldSecond}, uuid.NewString(), false)
			peerID := createJSONSubmission(t, env, cookie, batchID, student2, "学生乙",
				[][]byte{replacement}, uuid.NewString(), false)

			assertHashes := func(want ...string) {
				t.Helper()
				var hashes []string
				if err := env.pool.QueryRow(t.Context(),
					`SELECT array_agg(sha256 ORDER BY page_index)
					 FROM submission_asset_hashes WHERE submission_id=$1`, subID,
				).Scan(&hashes); err != nil || !slices.Equal(hashes, want) {
					t.Fatalf("submission hashes=%v err=%v, want %v", hashes, err, want)
				}
			}
			assertHashes(sha256Hex(sampleJPEGBytes), sha256Hex(oldSecond))
			if _, err := env.pool.Exec(t.Context(), `UPDATE submissions SET status='failed' WHERE id=$1`, subID); err != nil {
				t.Fatalf("mark submission failed: %v", err)
			}

			path := "/api/submissions/" + subID + "/run?allowDuplicates=true"
			var rr *httptest.ResponseRecorder
			if format == "multipart" {
				rr = env.doMultipart(path, cookie, nil, "files", "new.jpg", "image/jpeg", replacement)
			} else {
				rr = env.doJSON(http.MethodPost, path, cookie, map[string]any{
					"files": []map[string]any{{
						"name": "new.jpg", "mime": "image/jpeg", "data": base64.StdEncoding.EncodeToString(replacement),
					}},
				})
			}
			if rr.Code != http.StatusOK {
				t.Fatalf("replace submission files = %d %s", rr.Code, rr.Body.String())
			}
			assertHashes(sha256Hex(replacement))
			groups := fetchDuplicateGroups(t, env, cookie, batchID)
			assertSinglePageDuplicate(t, groups, subID, peerID, sha256Hex(replacement))
		})
	}
}

func TestPGMultipartStreamedHashPersistsAndJoinsGroup(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, teacherCookie := env.createUserSession("dup-multipart-teacher", "teacher")
	batchID, student1, student2 := seedDuplicatePageBatch(t, env, teacherID)
	image := append(append([]byte{}, sampleJPEGBytes...), 21)
	upload := func(studentID, label string) string {
		t.Helper()
		rr := env.doMultipart("/api/batches/"+batchID+"/submissions?allowDuplicates=true", teacherCookie, map[string]any{
			"label": label, "studentId": studentID,
			"requestId": uuid.NewString(), "pageOrderConfirmed": true,
		}, "files", "page-1.jpg", "image/jpeg", image)
		if rr.Code != http.StatusCreated {
			t.Fatalf("multipart create = %d %s", rr.Code, rr.Body.String())
		}
		var sub struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(rr.Body.Bytes(), &sub); err != nil || sub.ID == "" {
			t.Fatalf("decode multipart submission: %v body=%s", err, rr.Body.String())
		}
		return sub.ID
	}
	subA := upload(student1, "学生戊")
	subB := upload(student2, "学生己")

	wantHash := sha256Hex(image)
	var storedHash, assetKey string
	if err := env.pool.QueryRow(ctx,
		`SELECT sha256, asset_key FROM submission_asset_hashes WHERE submission_id=$1 AND page_index=1`, subA,
	).Scan(&storedHash, &assetKey); err != nil || storedHash != wantHash || assetKey == "" {
		t.Fatalf("streamed hash=%q key=%q err=%v, want %q", storedHash, assetKey, err, wantHash)
	}
	groups := fetchDuplicateGroups(t, env, teacherCookie, batchID)
	assertSinglePageDuplicate(t, groups, subA, subB, wantHash)
	var confirmed bool
	if err := env.pool.QueryRow(ctx,
		`SELECT COALESCE((source_files->0->>'orderConfirmed')::boolean, false)
		 FROM submissions WHERE id=$1`, subA,
	).Scan(&confirmed); err != nil || !confirmed {
		t.Fatalf("multipart orderConfirmed=%v err=%v, want true", confirmed, err)
	}
}

func createJSONSubmissionBody(
	t *testing.T,
	env *testEnv,
	cookie *http.Cookie,
	batchID, studentID, label string,
	images [][]byte,
	requestID string,
	orderConfirmed bool,
) string {
	t.Helper()
	files := make([]map[string]any, 0, len(images))
	for i, raw := range images {
		files = append(files, map[string]any{
			"name": "page-" + string(rune('1'+i)) + ".jpg",
			"mime": "image/jpeg",
			"data": base64.StdEncoding.EncodeToString(raw),
		})
	}
	body := map[string]any{
		"label": label, "requestId": requestID, "files": files,
	}
	if studentID != "" {
		body["studentId"] = studentID
	}
	if orderConfirmed {
		body["pageOrderConfirmed"] = true
	}
	rr := env.doJSON(http.MethodPost, "/api/batches/"+batchID+"/submissions?allowDuplicates=true", cookie, body)
	if rr.Code != http.StatusCreated && rr.Code != http.StatusOK {
		t.Fatalf("create submission = %d %s", rr.Code, rr.Body.String())
	}
	var submission struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &submission); err != nil || submission.ID == "" {
		t.Fatalf("decode submission: %v body=%s", err, rr.Body.String())
	}
	return submission.ID
}

func fetchDuplicateGroups(t *testing.T, env *testEnv, cookie *http.Cookie, batchID string) []duplicateGroupResponse {
	t.Helper()
	rr := env.doJSON(http.MethodGet, "/api/batches/"+batchID, cookie, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("get batch = %d %s", rr.Code, rr.Body.String())
	}
	var detail struct {
		DuplicatePages struct {
			Groups []duplicateGroupResponse `json:"groups"`
		} `json:"duplicatePages"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &detail); err != nil {
		t.Fatalf("decode batch detail: %v", err)
	}
	if detail.DuplicatePages.Groups == nil {
		t.Fatal("duplicatePages.groups must be an empty array, not null")
	}
	return detail.DuplicatePages.Groups
}

func assertSinglePageDuplicate(t *testing.T, groups []duplicateGroupResponse, subA, subB, wantHash string) {
	t.Helper()
	if len(groups) != 1 || groups[0].Kind != "full_duplicate" || len(groups[0].Entries) != 2 ||
		countEntries(groups, subA) != 1 || countEntries(groups, subB) != 1 {
		t.Fatalf("expected one full_duplicate for %s and %s only, got %+v", subA, subB, groups)
	}
	for _, entry := range groups[0].Entries {
		if entry.PageIndex != 1 || entry.SHA256Prefix != wantHash[:12] {
			t.Fatalf("duplicate entry=%+v, want page 1 prefix %q", entry, wantHash[:12])
		}
	}
}

func countEntries(groups []duplicateGroupResponse, submissionID string) int {
	count := 0
	for _, group := range groups {
		for _, entry := range group.Entries {
			if entry.SubmissionID == submissionID {
				count++
			}
		}
	}
	return count
}

func sha256Hex(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func TestPGDuplicatePagesResolveActiveSource(t *testing.T) {
	env := newTestEnv(t)
	teacher, cookie := env.createUserSession("sort-teacher", "teacher")
	batch, a, b := seedDuplicatePageBatch(t, env, teacher)
	imageB := append(append([]byte{}, sampleJPEGBytes...), 1)
	imageA := append(append([]byte{}, sampleJPEGBytes...), 2)
	sub := createJSONSubmission(t, env, cookie, batch, a, "甲", [][]byte{imageB, imageA}, uuid.NewString(), false)
	createJSONSubmission(t, env, cookie, batch, b, "乙", [][]byte{imageB}, uuid.NewString(), false)
	ctx := context.Background()
	if _, err := env.pool.Exec(ctx, `UPDATE submissions SET rendered_page_set_id='sorted' WHERE id=$1`, sub); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,source_file_index,width_px,height_px,full_image_key,preview_image_key)
 VALUES ('old','submission',$1,'stale',1,0,10,10,'B','B'),('pa','submission',$1,'sorted',1,1,10,10,'A','A'),('pb','submission',$1,'sorted',2,0,10,10,'B','B')`, sub); err != nil {
		t.Fatal(err)
	}
	for _, group := range fetchDuplicateGroups(t, env, cookie, batch) {
		for _, e := range group.Entries {
			if e.SubmissionID == sub && e.SHA256Prefix == sha256Hex(imageB)[:12] && e.PageIndex == 2 {
				return
			}
		}
	}
	t.Fatal("upload B was not mapped to displayed page 2")
}
