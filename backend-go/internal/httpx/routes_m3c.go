package httpx

import (
	"net/http"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

func init() {
	RegisterRouteModule(MountM3CRoutes)
}

// MountM3CRoutes mounts Milestone 3 Track C routes (30 logical routes + 6 HEAD media routes):
//   - Classes & teacher class-student mistake isolation views (/api/classes*)
//   - Online assignments full lifecycle & transactional River grading/indexing (/api/assignments*)
//   - Student H5 portal: join/leave classes, submit/view/export assignments, personal mistakes & corrections (/api/student/*)
func MountM3CRoutes(s *Server) {
	if s.Pool() == nil {
		return
	}
	var pyURL, pyUDS string
	if cfg := s.Config(); cfg != nil {
		pyURL = cfg.PyToolsURL
		pyUDS = cfg.PyToolsUDS
	}
	svc, err := classroom.NewService(classroom.Deps{
		Pool:       s.Pool(),
		Store:      s.Storage(),
		Bridge:     &classroomBridge{s: s},
		PyToolsURL: pyURL,
		PyToolsUDS: pyUDS,
		Logger:     s.Logger(),
		NowFunc:    s.Now,
	})
	if err != nil {
		if s.Logger() != nil {
			s.Logger().Error("failed to init M3-C classroom service", "err", err)
		}
		return
	}
	svc.RegisterRoutes(s.APIRouter())
}

type classroomBridge struct {
	s *Server
}

func toClassroomActor(a Actor) classroom.Actor {
	return classroom.Actor{
		ID:       a.ID,
		Username: a.Username,
		Role:     a.Role,
		Prefs:    a.Prefs,
	}
}

func (b *classroomBridge) Authenticate(r *http.Request) (classroom.Actor, error) {
	a, err := b.s.Authenticate(r)
	if err != nil {
		return classroom.Actor{}, err
	}
	return toClassroomActor(a), nil
}

func (b *classroomBridge) RequireTeacher(r *http.Request) (classroom.Actor, error) {
	a, err := b.s.RequireTeacher(r)
	if err != nil {
		return classroom.Actor{}, err
	}
	return toClassroomActor(a), nil
}

func (b *classroomBridge) RequireStudent(r *http.Request) (classroom.Actor, error) {
	a, err := b.s.RequireStudent(r)
	if err != nil {
		return classroom.Actor{}, err
	}
	return toClassroomActor(a), nil
}

func (b *classroomBridge) ClientIP(r *http.Request) string {
	if b.s.cfg == nil {
		return ClientIP(r, nil)
	}
	return ClientIP(r, b.s.cfg.TrustProxy)
}

func (b *classroomBridge) TakeAILimit(userID string) error {
	return b.s.TakeAILimit(userID)
}

func (b *classroomBridge) TakeUploadLimit(userID string) error {
	return b.s.TakeUploadLimit(userID)
}

func (b *classroomBridge) DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeStrictJSON(w, r, maxBytes, dst)
}

func (b *classroomBridge) DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeOptionalStrictJSON(w, r, maxBytes, dst)
}

func (b *classroomBridge) WriteJSON(w http.ResponseWriter, status int, v any) {
	WriteJSON(w, status, v)
}

func (b *classroomBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return b.s.Wrap(func(w http.ResponseWriter, r *http.Request) error {
		err := fn(w, r)
		if se, ok := classroom.IsStatusError(err); ok {
			return &AppError{Status: se.Status, Message: se.Message, RetryAfterSec: se.RetryAfterSec}
		}
		return err
	})
}
