package classroom

import (
	"crypto/rand"
	"fmt"
	"math/big"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type createClassRequest struct {
	Name optString `json:"name"`
}

func toClassView(c sqlcgen.Class) ClassView {
	return ClassView{
		ID:        c.ID,
		OwnerID:   c.OwnerID,
		Name:      c.Name,
		Code:      c.Code,
		CreatedAt: formatTime(c.CreatedAt),
	}
}

func toUserView(id, username, role string, disabled bool, prefs []byte, createdAt string) UserView {
	return UserView{
		ID:        id,
		Username:  username,
		Role:      role,
		Disabled:  disabled,
		Prefs:     parseUserPrefs(prefs),
		CreatedAt: createdAt,
	}
}

func generateRandomClassCode() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(900000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%06d", 100000+n.Int64()), nil
}

func (s *Service) handleListClasses(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var rows []sqlcgen.Class
	if actor.Role == "admin" {
		rows, err = s.q.ListAllClasses(r.Context())
	} else {
		rows, err = s.q.ListClassesByOwner(r.Context(), actor.ID)
	}
	if err != nil {
		return err
	}
	out := make([]ClassView, 0, len(rows))
	for _, c := range rows {
		out = append(out, toClassView(c))
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Service) handleCreateClass(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req createClassRequest
	if err := s.bridge.DecodeStrictJSON(w, r, defaultJSONBodyLimit, &req); err != nil {
		return err
	}
	if !req.Name.Set {
		return errBadRequest("数据校验失败")
	}
	name := strings.TrimSpace(req.Name.Value)
	if !validateSafeText(name, 1, 120) {
		return errBadRequest("数据校验失败")
	}

	for attempt := 0; attempt < 5; attempt++ {
		code, err := generateRandomClassCode()
		if err != nil {
			return err
		}
		created, err := s.q.InsertClass(r.Context(), sqlcgen.InsertClassParams{
			ID:        uuid.NewString(),
			OwnerID:   actor.ID,
			Name:      name,
			Code:      code,
			CreatedAt: s.now(),
		})
		if err == nil {
			s.bridge.WriteJSON(w, http.StatusCreated, toClassView(created))
			return nil
		}
		if db.IsUniqueViolation(err) && attempt < 4 {
			continue
		}
		if db.IsUniqueViolation(err) {
			return errConflict("生成班级码冲突，请重试")
		}
		return err
	}
	return errConflict("生成班级码冲突，请重试")
}

func (s *Service) handleListClassStudents(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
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
	rows, err := s.q.ListClassStudentUsers(r.Context(), cls.ID)
	if err != nil {
		return err
	}
	out := make([]UserView, 0, len(rows))
	for _, u := range rows {
		student := toUserView(u.ID, u.Username, u.Role, u.Disabled, u.Prefs, formatTime(u.CreatedAt))
		student.DisplayName = u.DisplayName
		student.AllowPasswordReset = u.AllowPasswordReset || actor.Role == "admin"
		out = append(out, student)
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Service) handleRemoveClassStudent(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	sid, err := validateID(chi.URLParam(r, "studentId"))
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
	n, err := s.q.DeleteMembershipsByClassAndStudent(r.Context(), sqlcgen.DeleteMembershipsByClassAndStudentParams{
		ClassID:   cls.ID,
		StudentID: sid,
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return errNotFound("记录不存在")
	}
	_, _ = s.pool.Exec(r.Context(),
		`UPDATE student_activation_tokens SET class_id = NULL WHERE user_id = $1 AND class_id = $2 AND used_at IS NULL`,
		sid, cls.ID,
	)
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// RefreshClassCodeResponse matches POST /api/classes/{id}/refresh-code (#121).
type RefreshClassCodeResponse struct {
	Class    ClassView `json:"class"`
	JoinCode string    `json:"joinCode"`
}

func (s *Service) handleRefreshClassCode(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var empty struct{}
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, defaultJSONBodyLimit, &empty); err != nil {
		return err
	}

	updated, err := withTxRetry(r.Context(), func() (sqlcgen.Class, error) {
		tx, bErr := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if bErr != nil {
			return sqlcgen.Class{}, bErr
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		liveCls, lErr := qtx.LockClassByID(r.Context(), cid)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				return sqlcgen.Class{}, errNotFound("记录不存在")
			}
			return sqlcgen.Class{}, lErr
		}
		if err := checkOwner(actor, liveCls.OwnerID); err != nil {
			return sqlcgen.Class{}, err
		}

		for attempt := 0; attempt < 12; attempt++ {
			nextCode, cErr := generateRandomClassCode()
			if cErr != nil {
				return sqlcgen.Class{}, cErr
			}
			if nextCode == liveCls.Code {
				continue
			}
			if _, spErr := tx.Exec(r.Context(), "SAVEPOINT sp_refresh_code"); spErr != nil {
				return sqlcgen.Class{}, spErr
			}
			var saved sqlcgen.Class
			uErr := tx.QueryRow(r.Context(),
				`UPDATE classes SET code = $2 WHERE id = $1 RETURNING id, owner_id, name, code, created_at`,
				liveCls.ID, nextCode,
			).Scan(&saved.ID, &saved.OwnerID, &saved.Name, &saved.Code, &saved.CreatedAt)
			if uErr == nil {
				_, _ = tx.Exec(r.Context(), "RELEASE SAVEPOINT sp_refresh_code")
				if cErr := tx.Commit(r.Context()); cErr != nil {
					return sqlcgen.Class{}, cErr
				}
				return saved, nil
			}
			_, _ = tx.Exec(r.Context(), "ROLLBACK TO SAVEPOINT sp_refresh_code")
			if db.IsUniqueViolation(uErr) {
				continue
			}
			return sqlcgen.Class{}, uErr
		}
		return sqlcgen.Class{}, errConflict("生成新班级码冲突，请重试")
	})
	if err != nil {
		return err
	}

	view := toClassView(updated)
	s.bridge.WriteJSON(w, http.StatusOK, RefreshClassCodeResponse{
		Class:    view,
		JoinCode: view.Code,
	})
	return nil
}
