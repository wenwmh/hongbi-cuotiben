package classroom

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"sync"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

const scryptWorkerConcurrency = 8

type studentImportEntry struct {
	StudentID string
	Username  string
	Password  *string
}

type scryptHashJob struct {
	username string
	password string
}

type addClassStudentsUnion struct {
	StudentID *string           `json:"studentId"`
	Username  *string           `json:"username"`
	Password  json.RawMessage   `json:"password"`
	Students  []json.RawMessage `json:"students"`
}

func parseAddClassStudentsUnion(req addClassStudentsUnion) ([]studentImportEntry, error) {
	hasPassword := len(req.Password) > 0
	if req.Students != nil {
		if req.StudentID != nil || req.Username != nil || hasPassword {
			return nil, errBadRequest("数据校验失败")
		}
		if len(req.Students) < 1 || len(req.Students) > 200 {
			return nil, errBadRequest("数据校验失败")
		}
		out := make([]studentImportEntry, 0, len(req.Students))
		for _, elem := range req.Students {
			e, err := parseSingleStudentEntry(elem)
			if err != nil {
				return nil, err
			}
			out = append(out, e)
		}
		return out, nil
	}
	if req.StudentID != nil {
		if req.Username != nil || hasPassword || !validIDRe.MatchString(*req.StudentID) {
			return nil, errBadRequest("数据校验失败")
		}
		return []studentImportEntry{{StudentID: *req.StudentID}}, nil
	}
	if req.Username == nil {
		return nil, errBadRequest("数据校验失败")
	}
	normU := strings.ToLower(strings.TrimSpace(*req.Username))
	if !validUsernameRe.MatchString(normU) {
		return nil, errBadRequest("数据校验失败")
	}
	var passPtr *string
	if hasPassword {
		if bytes.Equal(bytes.TrimSpace(req.Password), []byte("null")) {
			return nil, errBadRequest("数据校验失败")
		}
		var pw string
		if err := json.Unmarshal(req.Password, &pw); err != nil || len(pw) > crypto.MaxPasswordBytes || !validateSafeText(pw, 12, 256) {
			return nil, errBadRequest("数据校验失败")
		}
		passPtr = &pw
	}
	return []studentImportEntry{{Username: normU, Password: passPtr}}, nil
}

func parseSingleStudentEntry(raw []byte) (studentImportEntry, error) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil || len(m) == 0 {
		return studentImportEntry{}, errBadRequest("数据校验失败")
	}
	if sidRaw, hasSID := m["studentId"]; hasSID {
		if len(m) != 1 {
			return studentImportEntry{}, errBadRequest("数据校验失败")
		}
		var sid string
		if err := json.Unmarshal(sidRaw, &sid); err != nil || !validIDRe.MatchString(sid) {
			return studentImportEntry{}, errBadRequest("数据校验失败")
		}
		return studentImportEntry{StudentID: sid}, nil
	}
	uRaw, hasU := m["username"]
	if !hasU {
		return studentImportEntry{}, errBadRequest("数据校验失败")
	}
	for k := range m {
		if k != "username" && k != "password" {
			return studentImportEntry{}, errBadRequest("数据校验失败")
		}
	}
	var uname string
	if err := json.Unmarshal(uRaw, &uname); err != nil {
		return studentImportEntry{}, errBadRequest("数据校验失败")
	}
	normU := strings.ToLower(strings.TrimSpace(uname))
	if !validUsernameRe.MatchString(normU) {
		return studentImportEntry{}, errBadRequest("数据校验失败")
	}
	var passPtr *string
	if pRaw, hasP := m["password"]; hasP && !bytes.Equal(bytes.TrimSpace(pRaw), []byte("null")) {
		var pw string
		if err := json.Unmarshal(pRaw, &pw); err != nil || len(pw) > crypto.MaxPasswordBytes || !validateSafeText(pw, 12, 256) {
			return studentImportEntry{}, errBadRequest("数据校验失败")
		}
		passPtr = &pw
	} else if hasP {
		return studentImportEntry{}, errBadRequest("数据校验失败")
	}
	return studentImportEntry{Username: normU, Password: passPtr}, nil
}

func (s *Service) handleAddClassStudents(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req addClassStudentsUnion
	if err := s.bridge.DecodeStrictJSON(w, r, defaultJSONBodyLimit, &req); err != nil {
		return err
	}
	entries, err := parseAddClassStudentsUnion(req)
	if err != nil {
		return err
	}
	cls, err := s.q.GetClassByID(r.Context(), cid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, cls.OwnerID); err != nil {
		return err
	}

	// Precompute scrypt password hashes OUTSIDE the PG transaction via an 8-worker pool!
	var candNames []string
	for _, e := range entries {
		if e.Username != "" {
			candNames = append(candNames, e.Username)
		}
	}
	existingSet := make(map[string]bool)
	if uNames := uniqueStrings(candNames); len(uNames) > 0 {
		exRows, qErr := s.q.ListUsersByUsernames(r.Context(), uNames)
		if qErr != nil {
			return qErr
		}
		for _, u := range exRows {
			existingSet[u.Username] = true
		}
	}

	var jobs []scryptHashJob
	seenJob := make(map[string]bool)
	for _, e := range entries {
		if e.Username != "" && !existingSet[e.Username] && !seenJob[e.Username] {
			seenJob[e.Username] = true
			pw := uuid.NewString()
			if e.Password != nil {
				pw = *e.Password
			}
			jobs = append(jobs, scryptHashJob{username: e.Username, password: pw})
		}
	}
	preHashed, fallbackHash, err := precomputeScryptPool(jobs)
	if err != nil {
		return err
	}

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	added := make([]UserView, 0, len(entries))
	for _, e := range entries {
		var u sqlcgen.GetUserByIDRow
		var found bool
		if e.StudentID != "" {
			row, gErr := qtx.GetUserByID(r.Context(), e.StudentID)
			if gErr != nil && !db.IsNotFound(gErr) {
				return gErr
			}
			found = gErr == nil
			u = row
		} else {
			row, gErr := qtx.GetUserByUsername(r.Context(), e.Username)
			if gErr != nil && !db.IsNotFound(gErr) {
				return gErr
			}
			found = gErr == nil
			u = sqlcgen.GetUserByIDRow(row)
			if !found {
				ph := preHashed[e.Username]
				if ph == "" {
					ph = fallbackHash
				}
				ins, iErr := qtx.InsertStudentUser(r.Context(), sqlcgen.InsertStudentUserParams{
					ID:           uuid.NewString(),
					Username:     e.Username,
					PasswordHash: ph,
					CreatedAt:    s.now(),
				})
				if iErr != nil {
					return iErr
				}
				found = true
				u = sqlcgen.GetUserByIDRow(ins)
			}
		}
		if !found || u.Role != "student" {
			return errBadRequest("仅可添加学生账号")
		}
		if u.Disabled {
			return errBadRequest("不能将已停用的学生账号加入班级")
		}
		if err := qtx.InsertMembership(r.Context(), sqlcgen.InsertMembershipParams{
			ID:        uuid.NewString(),
			ClassID:   cls.ID,
			StudentID: u.ID,
			JoinedAt:  s.now(),
		}); err != nil {
			return err
		}
		added = append(added, toUserView(u.ID, u.Username, u.Role, u.Disabled, u.Prefs, formatTime(u.CreatedAt)))
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, added)
	return nil
}

func precomputeScryptPool(jobs []scryptHashJob) (map[string]string, string, error) {
	fallback, err := crypto.HashPassword(uuid.NewString())
	if err != nil {
		return nil, "", err
	}
	if len(jobs) == 0 {
		return nil, fallback, nil
	}
	out := make(map[string]string, len(jobs))
	var mu sync.Mutex
	var firstErr error
	ch := make(chan int, len(jobs))
	for i := range jobs {
		ch <- i
	}
	close(ch)

	workers := min(scryptWorkerConcurrency, len(jobs))
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for idx := range ch {
				h, hErr := crypto.HashPassword(jobs[idx].password)
				mu.Lock()
				if hErr != nil && firstErr == nil {
					firstErr = hErr
				} else if hErr == nil {
					out[jobs[idx].username] = h
				}
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return out, fallback, firstErr
}
