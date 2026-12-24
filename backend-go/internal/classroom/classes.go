package classroom

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type createClassRequest struct {
	Name *string `json:"name"`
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
	p := json.RawMessage("{}")
	if len(bytes.TrimSpace(prefs)) > 0 {
		p = json.RawMessage(prefs)
	}
	return UserView{
		ID:        id,
		Username:  username,
		Role:      role,
		Disabled:  disabled,
		Prefs:     p,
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
	if req.Name == nil {
		return errBadRequest("数据校验失败")
	}
	name := strings.TrimSpace(*req.Name)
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
		out = append(out, toUserView(u.ID, u.Username, u.Role, u.Disabled, u.Prefs, formatTime(u.CreatedAt)))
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
	w.WriteHeader(http.StatusNoContent)
	return nil
}
