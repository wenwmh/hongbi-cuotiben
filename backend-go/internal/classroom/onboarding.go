package classroom

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/identity"
)

type onboardStudent struct {
	DisplayName string `json:"displayName"`
	Username    string `json:"username"`
	Password    string `json:"password"`
}

type onboardRequest struct {
	Internal bool             `json:"internal"`
	Preview  *bool            `json:"preview"`
	Students []onboardStudent `json:"students"`
}

type onboardResult struct {
	Username          string `json:"username"`
	Status            string `json:"status"`
	Reason            string `json:"reason,omitempty"`
	TemporaryPassword string `json:"temporaryPassword,omitempty"`
	ExpiresAt         string `json:"expiresAt,omitempty"`
}

const chooseLogin = "请改用学号或追加数字区分"

func (s *Service) handleOnboard(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req onboardRequest
	if err := s.bridge.DecodeStrictJSON(w, r, defaultJSONBodyLimit, &req); err != nil {
		return err
	}
	if req.Preview == nil || len(req.Students) < 1 || len(req.Students) > maxBulkStudentImportItems {
		return errBadRequest("每批须有 1–200 名学生，并指定是否预览")
	}
	cls, err := s.q.GetClassByID(r.Context(), cid)
	if err != nil {
		return err
	}
	if err := checkOwner(actor, cls.OwnerID); err != nil {
		return err
	}
	var rows []onboardResult
	if req.Internal {
		rows, err = s.previewInternalRoster(r.Context(), cid, req.Students)
	} else {
		rows, err = s.previewOnboarding(r.Context(), cid, req.Students)
	}
	if err != nil {
		return err
	}
	if !*req.Preview {
		if err := s.createStudents(r.Context(), actor, cid, req.Students, rows, req.Internal); err != nil {
			return err
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	s.bridge.WriteJSON(w, http.StatusOK, rows)
	return nil
}

// Preserve input order, including rejected rows. Never return supplied secrets in a preview or failure.
func (s *Service) previewOnboarding(ctx context.Context, cid string, students []onboardStudent) ([]onboardResult, error) {
	rows := make([]onboardResult, len(students))
	logins, names, batchNames := map[string]int{}, map[string]int{}, map[string]int{}
	var lookup sqlcgen.FindStudentConflictsParams
	for i, student := range students {
		name := strings.TrimSpace(student.DisplayName)
		login, valid := identity.NormalizeUsername(firstNonEmpty(strings.TrimSpace(student.Username), name))
		students[i].DisplayName = name
		rows[i] = onboardResult{Username: login, Status: "invalid"}
		switch {
		case !identity.ValidDisplayName(name):
			rows[i].Reason = "姓名不能为空或超过 64 位"
		case !valid || strings.HasPrefix(login, "roster_"):
			rows[i].Reason = "登录账号格式错误"
		case student.Password != "" && !identity.ValidTemporary(student.Password):
			rows[i].Reason = "临时密码须为 8–256 位"
		default:
			rows[i].Status = "new"
			logins[login]++
			names[name]++
			batchNames[name]++
			lookup.Logins = append(lookup.Logins, login, strings.ToLower(name))
			lookup.Names = append(lookup.Names, name)
		}
	}
	internalByName, err := listClassInternalRosterByName(ctx, s.q, cid)
	if err != nil {
		return nil, err
	}
	found, err := s.q.FindStudentConflicts(ctx, lookup)
	if err != nil {
		return nil, err
	}
	existing := map[string]bool{}
	for _, u := range found {
		existing[u.Username] = true
		if !strings.HasPrefix(u.Username, "roster_") {
			names[u.DisplayName]++
		}
	}
	for i := range rows {
		row := &rows[i]
		if row.Status != "new" {
			continue
		}
		name := students[i].DisplayName
		canUpgradeInPlace := len(internalByName[name]) == 1 && batchNames[name] == 1
		sameName := names[name] > 1 || existing[strings.ToLower(name)]
		switch {
		case existing[row.Username]:
			row.Status = "existing"
			row.Reason = "已有账号，" + chooseLogin
		case logins[row.Username] > 1:
			row.Status = "duplicate"
			row.Reason = "重名或登录账号重复，" + chooseLogin
		case canUpgradeInPlace:
			row.Reason = "将为本班已有档案开通登录账号"
		case sameName && row.Username == strings.ToLower(name):
			row.Status = "duplicate"
			row.Reason = "重名或登录账号重复，" + chooseLogin
		case sameName:
			row.Reason = "重名，已使用独立登录账号"
		}
	}
	return rows, nil
}

// Re-check the operator after hashing, in the same transaction as the writes.
func verifyOperator(ctx context.Context, q *sqlcgen.Queries, actor Actor) error {
	live, err := q.GetUserByID(ctx, actor.ID)
	if err != nil {
		return err
	}
	if live.Disabled || live.Role != actor.Role || live.AuthVersion != actor.AuthVersion {
		return errForbidden("账号权限已变更，请重新登录")
	}
	return nil
}

func (s *Service) createStudents(ctx context.Context, actor Actor, cid string, students []onboardStudent, rows []onboardResult, internal bool) error {
	var jobs []scryptHashJob
	var pending []int
	used := map[string]bool{}
	for i, row := range rows {
		if row.Status != "new" {
			continue
		}
		if internal {
			secret, err := generateUnusableSecretPassword()
			if err != nil {
				return err
			}
			students[i].Password = secret
		}
		password := students[i].Password
		if password == "" {
			for {
				generated, err := identity.GenerateTemporary()
				if err != nil {
					return err
				}
				if !used[generated] {
					password = generated
					break
				}
			}
		}
		used[password] = true
		pending = append(pending, i)
		jobs = append(jobs, scryptHashJob{username: row.Username, password: password})
		students[i].Password = password
	}
	if len(pending) == 0 {
		return nil
	}
	// Use a stable unique-index lock order even when concurrent classes import reversed lists.
	sort.Slice(pending, func(i, j int) bool { return rows[pending[i]].Username < rows[pending[j]].Username })
	hashes, err := precomputeScryptPool(jobs)
	if err != nil {
		return err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := s.q.WithTx(tx)
	cls, err := q.LockClassByID(ctx, cid)
	if err != nil {
		return err
	}
	if err := checkOwner(actor, cls.OwnerID); err != nil {
		return err
	}
	if err := verifyOperator(ctx, q, actor); err != nil {
		return err
	}
	var existing map[string]bool
	var upgradeTargetByIdx map[int]string
	var expiry *time.Time
	now := s.now()
	if internal {
		existing, err = rosterNames(ctx, q, cid)
		if err != nil {
			return err
		}
	} else {
		deadline := now.Add(identity.TemporaryTTL)
		expiry = &deadline
		upgradeTargetByIdx, err = lockUpgradableRosterStudentsTx(ctx, q, cid, students, pending)
		if err != nil {
			return err
		}
	}
	for _, i := range pending {
		row := rows[i]
		if existing[students[i].DisplayName] {
			rows[i].Status = "existing"
			rows[i].Reason = "本班已有同名学生"
			continue
		}
		if uid := upgradeTargetByIdx[i]; uid != "" {
			upgraded, uErr := upgradeRosterStudentInPlaceTx(ctx, tx, cid, uid, row.Username, hashes[row.Username], expiry)
			if uErr != nil {
				return uErr
			}
			if !upgraded {
				rows[i].Status = "existing"
				rows[i].Reason = "已有账号，" + chooseLogin
				continue
			}
			rows[i].Status = "created"
			if expiry != nil {
				rows[i].TemporaryPassword = students[i].Password
				rows[i].ExpiresAt = formatTime(*expiry)
			}
			continue
		}
		user, err := q.InsertStudentUser(ctx, sqlcgen.InsertStudentUserParams{
			ID: uuid.NewString(), Username: row.Username, DisplayName: students[i].DisplayName,
			PasswordHash: hashes[row.Username], CreatedAt: now, TemporaryPasswordExpiresAt: expiry,
		})
		if db.IsNotFound(err) {
			rows[i].Status = "existing"
			rows[i].Reason = "已有账号，" + chooseLogin
			continue
		}
		if err != nil {
			return err
		}
		if err := q.InsertLinkedMembership(ctx, sqlcgen.InsertLinkedMembershipParams{
			ID: uuid.NewString(), StudentID: user.ID, ClassID: cid, JoinedAt: now,
			AllowPasswordReset: !internal,
		}); err != nil {
			return err
		}
		rows[i].Status = "created"
		if expiry != nil {
			rows[i].TemporaryPassword = students[i].Password
			rows[i].ExpiresAt = formatTime(*expiry)
		}
	}
	return tx.Commit(ctx)
}

func (s *Service) handleResetTemporary(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req struct {
		ClassID  string `json:"classId"`
		Password string `json:"password"`
	}
	if err := s.bridge.DecodeStrictJSON(w, r, defaultJSONBodyLimit, &req); err != nil {
		return err
	}
	const denied = "无权重置此学生的密码"
	admin := actor.Role == "admin"
	if req.ClassID != "" {
		req.ClassID, err = validateID(req.ClassID)
		if err != nil {
			return err
		}
	} else if !admin {
		return errForbidden(denied)
	}
	if req.Password == "" {
		req.Password, err = identity.GenerateTemporary()
		if err != nil {
			return err
		}
	}
	if !identity.ValidTemporary(req.Password) {
		return errBadRequest("临时密码须为 8–256 位")
	}
	hash, err := crypto.HashPassword(req.Password)
	if err != nil {
		return err
	}
	ctx := r.Context()
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := s.q.WithTx(tx)
	if req.ClassID != "" {
		cls, err := q.LockClassByID(ctx, req.ClassID)
		if !admin && db.IsNotFound(err) {
			return errForbidden(denied)
		}
		if err != nil {
			return err
		}
		if err := checkOwner(actor, cls.OwnerID); err != nil {
			return errForbidden(denied)
		}
	}
	// Preserve classes -> users -> memberships lock order, but disclose user state only after authorization.
	user, userErr := q.LockUserByID(ctx, sid)
	if userErr != nil && (admin || !db.IsNotFound(userErr)) {
		return userErr
	}
	if req.ClassID != "" {
		allowed, err := q.LockResetMembership(ctx, sqlcgen.LockResetMembershipParams{ClassID: req.ClassID, StudentID: sid})
		if err != nil && !db.IsNotFound(err) {
			return err
		}
		if err != nil || userErr != nil || (!admin && !allowed) {
			return errForbidden(denied)
		}
	}
	if user.Role != "student" {
		return errBadRequest("仅可为学生账号重置临时密码")
	}
	if user.Disabled {
		return errBadRequest("不能为已停用的学生账号重置临时密码")
	}
	if err := verifyOperator(ctx, q, actor); err != nil {
		return err
	}
	now := s.now()
	expiry := now.Add(identity.TemporaryTTL)
	if err := q.ResetTemporaryPassword(ctx, sqlcgen.ResetTemporaryPasswordParams{ID: sid, PasswordHash: hash, TemporaryPasswordExpiresAt: &expiry}); err != nil {
		return err
	}
	if err := q.DeleteStudentSessions(ctx, sid); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE student_activation_tokens SET used_at=$2 WHERE user_id=$1 AND used_at IS NULL`, sid, now); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	w.Header().Set("Cache-Control", "no-store")
	s.bridge.WriteJSON(w, http.StatusOK, onboardResult{Username: user.Username, Status: "reset", TemporaryPassword: req.Password, ExpiresAt: formatTime(expiry)})
	return nil
}
