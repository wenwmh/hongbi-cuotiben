package classroom

import (
	"context"
	"net/http"
	"net/url"
	"sort"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/identity"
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
	codeByUsername := make(map[string]string, len(candNames))
	for _, uname := range candNames {
		actCode, cErr := generateStudentActivationCode()
		if cErr != nil {
			return cErr
		}
		codeByUsername[uname] = actCode
		if !existingSet[uname] {
			unusablePw, gErr := generateUnusableSecretPassword()
			if gErr != nil {
				return gErr
			}
			hashJobs = append(hashJobs, scryptHashJob{username: uname, password: unusablePw})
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
		created   bool
	}
	var toJoin []pendingMembership
	viewByName := make(map[string]UserView, len(candNames))
	var orderedIncluded []string

	handleExistingAccount := func(u sqlcgen.GetUserByUsernameRow, uname string) error {
		if u.Role != "student" {
			out.Failed = append(out.Failed, BulkImportFailure{Username: uname, Reason: "该用户名属于教师或管理员账号，不可作为学生导入"})
			return nil
		}
		if u.Disabled {
			out.Failed = append(out.Failed, BulkImportFailure{Username: uname, Reason: "该学生账号已停用"})
			return nil
		}
		if !memberSet[u.ID] && !identity.CanLinkByLogin(uname, u.DisplayName) {
			out.Failed = append(out.Failed, BulkImportFailure{Username: uname, Reason: "已有账号，" + chooseLogin})
			return nil
		}
		viewByName[uname] = toUserView(u.ID, u.Username, u.Role, u.Disabled, u.Prefs, formatTime(u.CreatedAt))
		orderedIncluded = append(orderedIncluded, uname)
		if memberSet[u.ID] {
			out.AlreadyInClass = append(out.AlreadyInClass, uname)
		} else {
			out.AddedExisting = append(out.AddedExisting, uname)
			toJoin = append(toJoin, pendingMembership{studentID: u.ID, username: uname})
		}

		// P2-1: If this account is strictly a pending unactivated bulk-imported student (auth_version == 1
		// with prior student_activation_tokens and zero used tokens), rotate and issue a fresh 7-day code
		// without touching password_hash, auth_version, or any activated/self-registered student.
		rotated, rErr := maybeRotatePendingActivationToken(ctx, tx, u.ID, liveCls.ID, codeByUsername[uname], expiresAt, ts)
		if rErr != nil {
			return rErr
		}
		if rotated {
			out.Activations = append(out.Activations, buildActivationGrant(uname, codeByUsername[uname], expiresISO))
		}
		return nil
	}

	for _, uname := range candNames {
		u, gErr := qtx.GetUserByUsername(ctx, uname)
		if gErr != nil && !db.IsNotFound(gErr) {
			return out, gErr
		}
		if gErr == nil {
			if err := handleExistingAccount(u, uname); err != nil {
				return out, err
			}
			continue
		}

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
			u, gErr = qtx.GetUserByUsername(ctx, uname)
			if gErr != nil {
				return out, gErr
			}
			if err := handleExistingAccount(u, uname); err != nil {
				return out, err
			}
			continue
		}

		if _, tErr := tx.Exec(ctx, `
			INSERT INTO student_activation_tokens (id, user_id, class_id, token_hash, expires_at, created_at)
			VALUES ($1, $2, $3, $4, $5, $6)`,
			uuid.NewString(), ins.ID, liveCls.ID, sha256HexToken(actCode), expiresAt, ts,
		); tErr != nil {
			return out, tErr
		}

		viewByName[uname] = toUserView(ins.ID, ins.Username, ins.Role, ins.Disabled, ins.Prefs, formatTime(ins.CreatedAt))
		orderedIncluded = append(orderedIncluded, uname)
		toJoin = append(toJoin, pendingMembership{studentID: ins.ID, username: uname, created: true})
		out.Activations = append(out.Activations, buildActivationGrant(uname, actCode, expiresISO))
	}

	sort.Slice(toJoin, func(i, j int) bool { return toJoin[i].studentID < toJoin[j].studentID })
	for _, pm := range toJoin {
		if err := qtx.InsertLinkedMembership(ctx, sqlcgen.InsertLinkedMembershipParams{
			AllowPasswordReset: pm.created || actor.Role == "admin",
			ID:                 uuid.NewString(), ClassID: liveCls.ID, StudentID: pm.studentID, JoinedAt: ts,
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

func buildActivationGrant(uname, actCode, expiresISO string) StudentActivationGrant {
	return StudentActivationGrant{
		Username:       uname,
		ActivationCode: actCode,
		ExpiresAt:      expiresISO,
		ActivateURLPath: "/login?mode=activate&username=" + url.QueryEscape(uname) +
			"&code=" + url.QueryEscape(actCode),
	}
}

func maybeRotatePendingActivationToken(
	ctx context.Context,
	tx pgx.Tx,
	userID, classID, freshCode string,
	expiresAt, now time.Time,
) (bool, error) {
	if freshCode == "" {
		return false, nil
	}
	var hasPending bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM student_activation_tokens WHERE user_id = $1 AND used_at IS NULL AND class_id=$2)`,
		userID, classID,
	).Scan(&hasPending); err != nil || !hasPending {
		return false, err
	}
	var authVer int32
	var disabled bool
	if err := tx.QueryRow(ctx, `SELECT auth_version, disabled FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&authVer, &disabled); err != nil {
		if db.IsNotFound(err) {
			return false, nil
		}
		return false, err
	}
	if disabled || authVer != 1 {
		return false, nil
	}
	var totalTokens, usedTokens int
	if err := tx.QueryRow(ctx, `
		SELECT count(*), count(*) FILTER (WHERE used_at IS NOT NULL)
		FROM student_activation_tokens
		WHERE user_id = $1`, userID,
	).Scan(&totalTokens, &usedTokens); err != nil {
		return false, err
	}
	if totalTokens == 0 || usedTokens > 0 {
		return false, nil
	}
	if _, err := tx.Exec(ctx, `DELETE FROM student_activation_tokens WHERE user_id = $1 AND used_at IS NULL`, userID); err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO student_activation_tokens (id, user_id, class_id, token_hash, expires_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6)`,
		uuid.NewString(), userID, classID, sha256HexToken(freshCode), expiresAt, now,
	); err != nil {
		return false, err
	}
	return true, nil
}
