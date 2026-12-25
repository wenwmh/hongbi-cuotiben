package classroom

import (
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type joinClassRequest struct {
	ClassCode optString `json:"classCode"`
}

var errLiveClassGone = errors.New("live class deleted")

func (s *Service) handleStudentJoinClass(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	var req joinClassRequest
	if err := s.bridge.DecodeStrictJSON(w, r, defaultJSONBodyLimit, &req); err != nil {
		return err
	}
	if !req.ClassCode.Set {
		return errBadRequest("数据校验失败")
	}
	code := strings.TrimSpace(req.ClassCode.Value)
	if !validClassCode.MatchString(code) {
		return errBadRequest("数据校验失败")
	}

	joinIPKey := "join-ip:" + s.bridge.ClientIP(r)
	if blocked, retry := s.joinIPFailLimiter.isBlocked(joinIPKey); blocked {
		return errTooMany("加入班级尝试过于频繁，请稍后重试", retry)
	}
	if ok, retry := s.joinUserLimiter.take("join-user:" + actor.ID); !ok {
		return errTooMany("加入班级尝试过于频繁，请稍后重试", retry)
	}

	cls, err := s.q.GetClassByCode(r.Context(), code)
	if err != nil {
		if db.IsNotFound(err) {
			s.joinIPFailLimiter.recordFailure(joinIPKey)
			return errBadRequest("班级码无效，请核对后重试")
		}
		return err
	}

	resp, err := withTxRetry(r.Context(), func() (JoinClassResponse, error) {
		tx, bErr := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if bErr != nil {
			return JoinClassResponse{}, bErr
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		var liveCls sqlcgen.Class
		gErr := tx.QueryRow(r.Context(),
			`SELECT id, owner_id, name, code, created_at FROM classes WHERE id = $1 FOR SHARE`,
			cls.ID,
		).Scan(&liveCls.ID, &liveCls.OwnerID, &liveCls.Name, &liveCls.Code, &liveCls.CreatedAt)
		if gErr != nil {
			if db.IsNotFound(gErr) {
				return JoinClassResponse{}, errLiveClassGone
			}
			return JoinClassResponse{}, gErr
		}
		if liveCls.Code != code {
			return JoinClassResponse{}, errLiveClassGone
		}
		_, mErr := qtx.GetMembershipByClassAndStudent(r.Context(), sqlcgen.GetMembershipByClassAndStudentParams{
			ClassID: liveCls.ID, StudentID: actor.ID,
		})
		if mErr == nil {
			return JoinClassResponse{
				Joined:        false,
				AlreadyMember: true,
				Class:         JoinClassSummary{ID: liveCls.ID, Name: liveCls.Name, Code: liveCls.Code},
			}, nil
		}
		if !db.IsNotFound(mErr) {
			return JoinClassResponse{}, mErr
		}
		if iErr := qtx.InsertMembership(r.Context(), sqlcgen.InsertMembershipParams{
			ID:        uuid.NewString(),
			ClassID:   liveCls.ID,
			StudentID: actor.ID,
			JoinedAt:  s.now(),
		}); iErr != nil {
			return JoinClassResponse{}, iErr
		}
		if cErr := tx.Commit(r.Context()); cErr != nil {
			return JoinClassResponse{}, cErr
		}
		return JoinClassResponse{
			Joined:        true,
			AlreadyMember: false,
			Class:         JoinClassSummary{ID: liveCls.ID, Name: liveCls.Name, Code: liveCls.Code},
		}, nil
	})
	if err != nil {
		if errors.Is(err, errLiveClassGone) {
			s.joinIPFailLimiter.recordFailure(joinIPKey)
			return errBadRequest("班级码无效，请核对后重试")
		}
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, resp)
	return nil
}

func (s *Service) handleStudentListClasses(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	rows, err := s.q.ListStudentClasses(r.Context(), actor.ID)
	if err != nil {
		return err
	}
	out := make([]StudentClassView, 0, len(rows))
	for _, row := range rows {
		out = append(out, StudentClassView{
			ID:              row.ID,
			Name:            row.Name,
			Code:            row.Code,
			TeacherUsername: row.TeacherUsername,
			JoinedAt:        formatTime(row.JoinedAt),
		})
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Service) handleStudentLeaveClass(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	cid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	n, err := s.q.DeleteMembershipsByClassAndStudent(r.Context(), sqlcgen.DeleteMembershipsByClassAndStudentParams{
		ClassID:   cid,
		StudentID: actor.ID,
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return errNotFound("未加入该班级")
	}
	s.bridge.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
	return nil
}
