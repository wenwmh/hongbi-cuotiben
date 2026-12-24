package classroom

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

const (
	studentActivationTTL      = 7 * 24 * time.Hour
	activationCodeAlphabet    = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	maxBulkStudentImportItems = 200
)

// StudentActivationGrant is returned ONLY in the immediate POST /api/classes/{id}/students/bulk response (#118).
type StudentActivationGrant struct {
	Username        string `json:"username"`
	ActivationCode  string `json:"activationCode"`
	ExpiresAt       string `json:"expiresAt"`
	ActivateURLPath string `json:"activateUrlPath"`
}

// BulkImportFailure records one skipped/rejected username during bulk student import.
type BulkImportFailure struct {
	Username string `json:"username"`
	Reason   string `json:"reason"`
}

// BulkImportStudentsResponse matches POST /api/classes/{id}/students/bulk wire contract (#118).
type BulkImportStudentsResponse struct {
	Students       []UserView               `json:"students"`
	Activations    []StudentActivationGrant `json:"activations"`
	AddedExisting  []string                 `json:"addedExisting"`
	AlreadyInClass []string                 `json:"alreadyInClass"`
	Failed         []BulkImportFailure      `json:"failed"`
}

type bulkStudentsRequest struct {
	Students  json.RawMessage `json:"students"`
	Usernames json.RawMessage `json:"usernames"`
}

type bulkStudentItemObj struct {
	Username optString `json:"username"`
	Password optString `json:"password"`
}

func generateStudentActivationCode() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	var b strings.Builder
	b.Grow(19)
	for i := 0; i < 16; i++ {
		if i > 0 && i%4 == 0 {
			b.WriteByte('-')
		}
		b.WriteByte(activationCodeAlphabet[int(raw[i])%len(activationCodeAlphabet)])
	}
	return b.String(), nil
}

func generateUnusableSecretPassword() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

func sha256HexToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func parseBulkStudentUsernames(req bulkStudentsRequest) (validNames []string, immediateFailed []BulkImportFailure, err error) {
	hasStudents := len(bytes.TrimSpace(req.Students)) > 0
	hasUsernames := len(bytes.TrimSpace(req.Usernames)) > 0
	if hasStudents == hasUsernames {
		return nil, nil, errBadRequest("数据校验失败")
	}

	rawArr := bytes.TrimSpace(req.Students)
	if hasUsernames {
		rawArr = bytes.TrimSpace(req.Usernames)
	}
	if bytes.Equal(rawArr, []byte("null")) {
		return nil, nil, errBadRequest("数据校验失败")
	}

	var elems []json.RawMessage
	if err := json.Unmarshal(rawArr, &elems); err != nil || len(elems) < 1 || len(elems) > maxBulkStudentImportItems {
		return nil, nil, errBadRequest("数据校验失败")
	}

	seen := make(map[string]bool, len(elems))
	for _, elem := range elems {
		trimmed := bytes.TrimSpace(elem)
		var rawName string
		if len(trimmed) > 0 && trimmed[0] == '"' {
			if err := json.Unmarshal(trimmed, &rawName); err != nil {
				return nil, nil, errBadRequest("数据校验失败")
			}
		} else {
			if hasUsernames {
				return nil, nil, errBadRequest("数据校验失败")
			}
			var obj bulkStudentItemObj
			if err := decodeStrictJSONBytes(trimmed, &obj); err != nil || !obj.Username.Set {
				return nil, nil, errBadRequest("数据校验失败")
			}
			rawName = obj.Username.Value
		}

		norm := strings.ToLower(strings.TrimSpace(rawName))
		if norm == "" {
			immediateFailed = append(immediateFailed, BulkImportFailure{Username: rawName, Reason: "用户名不能为空"})
			continue
		}
		if seen[norm] {
			continue
		}
		seen[norm] = true
		if !validUsernameRe.MatchString(norm) {
			immediateFailed = append(immediateFailed, BulkImportFailure{Username: norm, Reason: "用户名格式无效（需 3-64 位小写字母、数字或 _.-）"})
			continue
		}
		validNames = append(validNames, norm)
	}
	return validNames, immediateFailed, nil
}

func (s *Service) handleBulkAddClassStudents(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req bulkStudentsRequest
	if err := s.bridge.DecodeStrictJSON(w, r, defaultJSONBodyLimit, &req); err != nil {
		return err
	}
	candNames, preFailed, err := parseBulkStudentUsernames(req)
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

	if len(candNames) == 0 {
		s.bridge.WriteJSON(w, http.StatusOK, BulkImportStudentsResponse{
			Students:       []UserView{},
			Activations:    []StudentActivationGrant{},
			AddedExisting:  []string{},
			AlreadyInClass: []string{},
			Failed:         nonNilFailures(preFailed),
		})
		return nil
	}

	existingSet := make(map[string]bool, len(candNames))
	exRows, err := s.q.ListUsersByUsernames(r.Context(), uniqueStrings(candNames))
	if err != nil {
		return err
	}
	for _, u := range exRows {
		existingSet[u.Username] = true
	}

	// Precompute random unusable password hashes & one-time activation codes OUTSIDE TX.
	var hashJobs []scryptHashJob
	codeByUsername := make(map[string]string)
	for _, uname := range candNames {
		if !existingSet[uname] {
			unusablePw, gErr := generateUnusableSecretPassword()
			if gErr != nil {
				return gErr
			}
			actCode, cErr := generateStudentActivationCode()
			if cErr != nil {
				return cErr
			}
			hashJobs = append(hashJobs, scryptHashJob{username: uname, password: unusablePw})
			codeByUsername[uname] = actCode
		}
	}
	preHashed, err := precomputeScryptPool(hashJobs)
	if err != nil {
		return err
	}

	resp, err := withTxRetry(r.Context(), func() (BulkImportStudentsResponse, error) {
		return s.bulkAddClassStudentsTx(r.Context(), actor, cls.ID, candNames, preFailed, preHashed, codeByUsername)
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, resp)
	return nil
}

func (s *Service) bulkAddClassStudentsTx(
	ctx context.Context,
	actor Actor,
	classID string,
	candNames []string,
	preFailed []BulkImportFailure,
	preHashed map[string]string,
	codeByUsername map[string]string,
) (BulkImportStudentsResponse, error) {
	out := BulkImportStudentsResponse{
		Students:       []UserView{},
		Activations:    []StudentActivationGrant{},
		AddedExisting:  []string{},
		AlreadyInClass: []string{},
		Failed:         nonNilFailures(preFailed),
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return out, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	liveCls, err := qtx.LockClassByID(ctx, classID)
	if err != nil {
		if db.IsNotFound(err) {
			return out, errNotFound("记录不存在")
		}
		return out, err
	}
	if err := checkOwner(actor, liveCls.OwnerID); err != nil {
		return out, err
	}

	existingMembers, err := qtx.ListClassMemberships(ctx, liveCls.ID)
	if err != nil {
		return out, err
	}
	memberSet := make(map[string]bool, len(existingMembers))
	for _, m := range existingMembers {
		memberSet[m.StudentID] = true
	}

	ts := s.now()
	expiresAt := ts.Add(studentActivationTTL)
	expiresISO := formatTime(expiresAt)

	type pendingMembership struct {
		studentID string
		username  string
		isNew     bool
	}
	var toJoin []pendingMembership
	viewByName := make(map[string]UserView, len(candNames))
	var orderedIncluded []string

	for _, uname := range candNames {
		u, gErr := qtx.GetUserByUsername(ctx, uname)
		if gErr != nil && !db.IsNotFound(gErr) {
			return out, gErr
		}
		if gErr == nil {
			// Existing account: NEVER modify password_hash, auth_version, or sessions!
			if u.Role != "student" {
				out.Failed = append(out.Failed, BulkImportFailure{Username: uname, Reason: "该用户名属于教师或管理员账号，不可作为学生导入"})
				continue
			}
			if u.Disabled {
				out.Failed = append(out.Failed, BulkImportFailure{Username: uname, Reason: "该学生账号已停用"})
				continue
			}
			viewByName[uname] = toUserView(u.ID, u.Username, u.Role, u.Disabled, u.Prefs, formatTime(u.CreatedAt))
			orderedIncluded = append(orderedIncluded, uname)
			if memberSet[u.ID] {
				out.AlreadyInClass = append(out.AlreadyInClass, uname)
			} else {
				out.AddedExisting = append(out.AddedExisting, uname)
				toJoin = append(toJoin, pendingMembership{studentID: u.ID, username: uname, isNew: false})
			}
			continue
		}

		// Brand-new username: create pending student account + SHA-256 hashed activation token.
		ph := preHashed[uname]
		actCode := codeByUsername[uname]
		if ph == "" || actCode == "" {
			return out, errConflict("并发写入冲突，请稍后重试")
		}
		ins, iErr := qtx.InsertStudentUser(ctx, sqlcgen.InsertStudentUserParams{
			ID: uuid.NewString(), Username: uname, PasswordHash: ph, CreatedAt: ts,
		})
		if iErr != nil {
			if !db.IsNotFound(iErr) {
				return out, iErr
			}
			// Concurrently created right before InsertStudentUser: re-read without overwriting password!
			u, gErr = qtx.GetUserByUsername(ctx, uname)
			if gErr != nil {
				return out, gErr
			}
			if u.Role != "student" {
				out.Failed = append(out.Failed, BulkImportFailure{Username: uname, Reason: "该用户名属于教师或管理员账号，不可作为学生导入"})
				continue
			}
			if u.Disabled {
				out.Failed = append(out.Failed, BulkImportFailure{Username: uname, Reason: "该学生账号已停用"})
				continue
			}
			viewByName[uname] = toUserView(u.ID, u.Username, u.Role, u.Disabled, u.Prefs, formatTime(u.CreatedAt))
			orderedIncluded = append(orderedIncluded, uname)
			if memberSet[u.ID] {
				out.AlreadyInClass = append(out.AlreadyInClass, uname)
			} else {
				out.AddedExisting = append(out.AddedExisting, uname)
				toJoin = append(toJoin, pendingMembership{studentID: u.ID, username: uname, isNew: false})
			}
			continue
		}

		tokenHash := sha256HexToken(actCode)
		if _, tErr := tx.Exec(ctx, `
			INSERT INTO student_activation_tokens (id, user_id, class_id, token_hash, expires_at, created_at)
			VALUES ($1, $2, $3, $4, $5, $6)`,
			uuid.NewString(), ins.ID, liveCls.ID, tokenHash, expiresAt, ts,
		); tErr != nil {
			return out, tErr
		}

		viewByName[uname] = toUserView(ins.ID, ins.Username, ins.Role, ins.Disabled, ins.Prefs, formatTime(ins.CreatedAt))
		orderedIncluded = append(orderedIncluded, uname)
		toJoin = append(toJoin, pendingMembership{studentID: ins.ID, username: uname, isNew: true})
		out.Activations = append(out.Activations, StudentActivationGrant{
			Username:       uname,
			ActivationCode: actCode,
			ExpiresAt:      expiresISO,
			ActivateURLPath: "/login?mode=activate&username=" + url.QueryEscape(uname) +
				"&code=" + url.QueryEscape(actCode),
		})
	}

	sort.Slice(toJoin, func(i, j int) bool { return toJoin[i].studentID < toJoin[j].studentID })
	for _, pm := range toJoin {
		if err := qtx.InsertMembership(ctx, sqlcgen.InsertMembershipParams{
			ID: uuid.NewString(), ClassID: liveCls.ID, StudentID: pm.studentID, JoinedAt: ts,
		}); err != nil {
			return out, err
		}
	}

	for _, uname := range orderedIncluded {
		out.Students = append(out.Students, viewByName[uname])
	}

	if err := tx.Commit(ctx); err != nil {
		return out, err
	}
	return out, nil
}

func nonNilFailures(in []BulkImportFailure) []BulkImportFailure {
	if len(in) == 0 {
		return []BulkImportFailure{}
	}
	out := make([]BulkImportFailure, len(in))
	copy(out, in)
	return out
}
