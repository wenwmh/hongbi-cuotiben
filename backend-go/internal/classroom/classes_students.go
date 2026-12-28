package classroom

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"sync"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/identity"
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

type errNeedPasswordHash struct {
	username string
	password string
}

func (e errNeedPasswordHash) Error() string { return "need password hash outside tx: " + e.username }

type singleStudentEntryPayload struct {
	StudentID optString `json:"studentId"`
	Username  optString `json:"username"`
	Password  optString `json:"password"`
}

type addClassStudentsUnion struct {
	StudentID optString       `json:"studentId"`
	Username  optString       `json:"username"`
	Password  optString       `json:"password"`
	Students  json.RawMessage `json:"students"`
}

func parseAddClassStudentsUnion(req addClassStudentsUnion) ([]studentImportEntry, error) {
	if len(req.Students) > 0 {
		if req.StudentID.Set || req.Username.Set || req.Password.Set {
			return nil, errBadRequest("数据校验失败")
		}
		trimmed := bytes.TrimSpace(req.Students)
		if bytes.Equal(trimmed, []byte("null")) {
			return nil, errBadRequest("数据校验失败")
		}
		var rawElems []json.RawMessage
		if err := json.Unmarshal(trimmed, &rawElems); err != nil || len(rawElems) < 1 || len(rawElems) > 200 {
			return nil, errBadRequest("数据校验失败")
		}
		out := make([]studentImportEntry, 0, len(rawElems))
		for _, elem := range rawElems {
			e, err := parseSingleStudentEntry(elem)
			if err != nil {
				return nil, err
			}
			out = append(out, e)
		}
		return out, nil
	}
	return parseValidatedStudentFields(singleStudentEntryPayload{
		StudentID: req.StudentID,
		Username:  req.Username,
		Password:  req.Password,
	})
}

func parseSingleStudentEntry(raw []byte) (studentImportEntry, error) {
	var p singleStudentEntryPayload
	if err := decodeStrictJSONBytes(raw, &p); err != nil {
		return studentImportEntry{}, err
	}
	es, err := parseValidatedStudentFields(p)
	if err != nil {
		return studentImportEntry{}, err
	}
	return es[0], nil
}

func parseValidatedStudentFields(p singleStudentEntryPayload) ([]studentImportEntry, error) {
	if p.StudentID.Set {
		if p.Username.Set || p.Password.Set || !validIDRe.MatchString(p.StudentID.Value) {
			return nil, errBadRequest("数据校验失败")
		}
		return []studentImportEntry{{StudentID: p.StudentID.Value}}, nil
	}
	if !p.Username.Set {
		return nil, errBadRequest("数据校验失败")
	}
	normU, valid := identity.NormalizeUsername(p.Username.Value)
	if !valid {
		return nil, errBadRequest("数据校验失败")
	}
	var passPtr *string
	if p.Password.Set {
		pw := p.Password.Value
		if !identity.ValidTemporary(pw) {
			return nil, errBadRequest("数据校验失败")
		}
		passPtr = &pw
	}
	return []studentImportEntry{{Username: normU, Password: passPtr}}, nil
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

	pwByUsername := make(map[string]string)
	var candNames []string
	for _, e := range entries {
		if e.Username != "" {
			candNames = append(candNames, e.Username)
			if _, seen := pwByUsername[e.Username]; seen && !identity.CanLinkByLogin(e.Username, "") {
				return errBadRequest("重名或学号重复，" + chooseLogin)
			} else if !seen {
				if e.Password != nil {
					pwByUsername[e.Username] = *e.Password
				} else {
					pwByUsername[e.Username] = uuid.NewString()
				}
			}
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

	// Precompute scrypt hashes OUTSIDE TX via 8-worker pool; 0 scrypt work when len(jobs)==0!
	var jobs []scryptHashJob
	for _, uname := range uniqueStrings(candNames) {
		if !existingSet[uname] {
			jobs = append(jobs, scryptHashJob{username: uname, password: pwByUsername[uname]})
		}
	}
	preHashed, err := precomputeScryptPool(jobs)
	if err != nil {
		return err
	}

	// If a previously existing user was concurrently deleted right before TX, abort TX,
	// hash the teacher's explicit password OUTSIDE TX, and retry cleanly.
	for round := 0; round < 3; round++ {
		added, txErr := withTxRetry(r.Context(), func() ([]UserView, error) {
			return s.addClassStudentsTx(r.Context(), actor, cls.ID, entries, pwByUsername, preHashed)
		})
		if txErr == nil {
			s.bridge.WriteJSON(w, http.StatusOK, added)
			return nil
		}
		var need errNeedPasswordHash
		if errors.As(txErr, &need) && round < 2 {
			h, hErr := crypto.HashPassword(need.password)
			if hErr != nil {
				return hErr
			}
			preHashed[need.username] = h
			continue
		}
		return txErr
	}
	return errConflict("并发写入冲突，请稍后重试")
}

func (s *Service) addClassStudentsTx(
	ctx context.Context,
	actor Actor,
	classID string,
	entries []studentImportEntry,
	pwByUsername map[string]string,
	preHashed map[string]string,
) ([]UserView, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	// Global lock order: classes(5) -> users(12, COLLATE "C" ASC) -> memberships(COLLATE "C" ASC).
	liveCls, err := qtx.LockClassByID(ctx, classID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil, errNotFound("记录不存在")
		}
		return nil, err
	}
	if err := checkOwner(actor, liveCls.OwnerID); err != nil {
		return nil, err
	}

	var sids, unames []string
	for _, e := range entries {
		if e.StudentID != "" {
			sids = append(sids, e.StudentID)
		} else {
			unames = append(unames, e.Username)
		}
	}
	byID := make(map[string]UserView)
	byName := make(map[string]UserView)
	var resolvedStudentIDs []string
	created := map[string]bool{}

	for _, sid := range uniqueStrings(sids) {
		u, gErr := qtx.GetUserByID(ctx, sid)
		if gErr != nil {
			if db.IsNotFound(gErr) {
				return nil, errBadRequest("仅可添加学生账号")
			}
			return nil, gErr
		}
		if err := validateActiveStudentRow(u.Role, u.Disabled); err != nil {
			return nil, err
		}
		byID[sid] = toUserView(u.ID, u.Username, u.Role, u.Disabled, u.Prefs, formatTime(u.CreatedAt))
		resolvedStudentIDs = append(resolvedStudentIDs, u.ID)
	}

	for _, uname := range uniqueStrings(unames) {
		u, gErr := qtx.GetUserByUsername(ctx, uname)
		if gErr != nil && !db.IsNotFound(gErr) {
			return nil, gErr
		}
		if db.IsNotFound(gErr) {
			ph := preHashed[uname]
			if ph == "" {
				return nil, errNeedPasswordHash{username: uname, password: pwByUsername[uname]}
			}
			expires := s.now().Add(identity.TemporaryTTL)
			ins, iErr := qtx.InsertStudentUser(ctx, sqlcgen.InsertStudentUserParams{
				ID: uuid.NewString(), Username: uname, PasswordHash: ph, CreatedAt: s.now(), TemporaryPasswordExpiresAt: &expires,
			})
			if iErr != nil {
				if !db.IsNotFound(iErr) {
					return nil, iErr
				}
				// Concurrent transaction inserted the same username first (ON CONFLICT DO NOTHING); re-read it.
				u, gErr = qtx.GetUserByUsername(ctx, uname)
				if gErr != nil {
					if db.IsNotFound(gErr) {
						return nil, errConflict("并发写入冲突，请稍后重试")
					}
					return nil, gErr
				}
			} else {
				created[ins.ID] = true
				u = sqlcgen.GetUserByUsernameRow(ins)
			}
		}
		if err := validateActiveStudentRow(u.Role, u.Disabled); err != nil {
			return nil, err
		}
		if !created[u.ID] && !identity.CanLinkByLogin(uname, u.DisplayName) {
			return nil, errConflict("已有账号，" + chooseLogin)
		}
		byName[uname] = toUserView(u.ID, u.Username, u.Role, u.Disabled, u.Prefs, formatTime(u.CreatedAt))
		resolvedStudentIDs = append(resolvedStudentIDs, u.ID)
	}

	sort.Strings(resolvedStudentIDs)
	ts := s.now()
	var prevSID string
	for _, sid := range resolvedStudentIDs {
		if sid == prevSID {
			continue
		}
		prevSID = sid
		if err := qtx.InsertLinkedMembership(ctx, sqlcgen.InsertLinkedMembershipParams{
			AllowPasswordReset: created[sid] || actor.Role == "admin",
			ID:                 uuid.NewString(), ClassID: liveCls.ID, StudentID: sid, JoinedAt: ts,
		}); err != nil {
			return nil, err
		}
	}

	added := make([]UserView, len(entries))
	for i, e := range entries {
		if e.StudentID != "" {
			added[i] = byID[e.StudentID]
		} else {
			added[i] = byName[e.Username]
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return added, nil
}

func validateActiveStudentRow(role string, disabled bool) error {
	if role != "student" {
		return errBadRequest("仅可添加学生账号")
	}
	if disabled {
		return errBadRequest("不能将已停用的学生账号加入班级")
	}
	return nil
}

func precomputeScryptPool(jobs []scryptHashJob) (map[string]string, error) {
	out := make(map[string]string, len(jobs))
	if len(jobs) == 0 {
		return out, nil
	}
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
	return out, firstErr
}
