package httpx

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

func init() {
	RegisterRouteModule(MountM3ARoutes)
}

// MountM3ARoutes mounts all 10 M3-A synchronous AI & mistake intelligence endpoints onto /api:
//   - POST /api/tools/sort-pages
//   - POST /api/batches/{id}/summary
//   - POST /api/mistakes/search
//   - POST /api/mistakes/search-by-image
//   - POST /api/mistakes/{id}/index
//   - POST /api/mistakes/{id}/corrections/check
//   - POST /api/mistakes/{id}/hint
//   - POST /api/mistakes/{id}/similar
//   - POST /api/student/mistakes/search-by-image
//   - POST /api/student/mistakes/{id}/corrections/check
func MountM3ARoutes(s *Server) {
	MountM3ARoutesWithOptions(netguard.Options{}, nil)(s)
}

// MountM3ARoutesWithOptions mounts M3-A routes with optional test overrides (netguard & askOverride).
func MountM3ARoutesWithOptions(netOpts netguard.Options, askOverride grader.AskFunc) RouteRegistrar {
	return func(s *Server) {
		if s.Pool() == nil {
			return
		}
		mergedOpts := mergeInfraNetguardOptions(s, netOpts)
		gw := agent.NewModelGateway(mergedOpts)
		engine := agent.NewReActEngine(gw)

		svc, err := grader.NewService(grader.ServiceDeps{
			Pool:        s.Pool(),
			Box:         s.SecretBox(),
			Store:       s.Storage(),
			PyTools:     s.PyTools(),
			Engine:      engine,
			Gateway:     gw,
			Bridge:      newM3ABridge(s),
			Logger:      s.Logger(),
			NowFunc:     s.nowFn,
			AskOverride: askOverride,
		})
		if err != nil {
			if s.Logger() != nil {
				s.Logger().Error("failed to init M3-A grader service", "err", err)
			}
			return
		}
		svc.MountRoutes(s.APIRouter())
	}
}

type m3aBridge struct {
	s *Server
}

func newM3ABridge(s *Server) *m3aBridge {
	return &m3aBridge{s: s}
}

func (b *m3aBridge) RequireTeacher(r *http.Request) (grader.Actor, error) {
	a, err := b.s.RequireTeacher(r)
	if err != nil {
		return grader.Actor{}, err
	}
	return grader.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
}

func (b *m3aBridge) RequireStudent(r *http.Request) (grader.Actor, error) {
	a, err := b.s.RequireStudent(r)
	if err != nil {
		return grader.Actor{}, err
	}
	return grader.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
}

func (b *m3aBridge) TakeAILimit(userID string) error {
	if err := b.s.TakeAILimit(userID); err != nil {
		return err
	}
	if b.s.Pool() == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	var role string
	var disabled bool
	if err := b.s.Pool().QueryRow(ctx, `SELECT role, disabled FROM users WHERE id = $1`, userID).Scan(&role, &disabled); err != nil {
		if db.IsNotFound(err) {
			return ErrForbidden("没有权限")
		}
		return &AppError{Status: http.StatusServiceUnavailable, Message: "数据库服务暂不可用，请稍后重试"}
	}
	if disabled {
		return ErrForbidden("没有权限")
	}
	if role == "student" {
		if _, bErr := classroom.CheckAndConsumeStudentAIBudget(
			ctx,
			b.s.Pool(),
			userID,
			b.s.Now(),
			classroom.LoadStudentAIBudgetConfigFromEnv(),
		); bErr != nil {
			if se, ok := classroom.IsStatusError(bErr); ok {
				return &AppError{Status: se.Status, Message: se.Message, RetryAfterSec: se.RetryAfterSec}
			}
			return &AppError{Status: http.StatusServiceUnavailable, Message: "数据库服务暂不可用，请稍后重试"}
		}
	}
	return nil
}
func (b *m3aBridge) TakeUploadLimit(userID string) error { return b.s.TakeUploadLimit(userID) }
func (b *m3aBridge) HandlesStudentAIBudget() bool        { return true }

func (b *m3aBridge) DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeStrictJSON(w, r, maxBytes, dst)
}

func (b *m3aBridge) DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeOptionalStrictJSON(w, r, maxBytes, dst)
}

func (b *m3aBridge) WriteJSON(w http.ResponseWriter, status int, v any) {
	WriteJSON(w, status, v)
}

func (b *m3aBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return b.s.wrap(func(w http.ResponseWriter, r *http.Request) error {
		err := fn(w, r)
		if err == nil {
			return nil
		}
		var se *grader.StatusError
		if errors.As(err, &se) {
			return &AppError{
				Status:        se.Status,
				Message:       se.Message,
				RetryAfterSec: se.RetryAfterSec,
			}
		}
		return err
	})
}

func (b *m3aBridge) RecordStudentAuxUsage(studentID, billingOwnerID string, meta agent.AIMeta) {
	studentID = strings.TrimSpace(studentID)
	billingOwnerID = strings.TrimSpace(billingOwnerID)
	if billingOwnerID == "" {
		billingOwnerID = studentID
	}
	if b.s.AuxUsage() != nil && billingOwnerID != "" {
		b.s.AuxUsage().RecordMeta(billingOwnerID, "student", meta)
	}
	if b.s.Pool() != nil && studentID != "" {
		_ = classroom.RecordStudentAIUsage(
			context.Background(),
			b.s.Pool(),
			studentID,
			b.s.Now(),
			meta.InputTokens+meta.OutputTokens,
			meta.CostUsd,
		)
	}
}

func (b *m3aBridge) RecordAuxUsage(ownerID string, meta agent.AIMeta) {
	ownerID = strings.TrimSpace(ownerID)
	if ownerID == "" {
		return
	}
	if b.s.AuxUsage() != nil {
		b.s.AuxUsage().RecordMeta(ownerID, "helper", meta)
	}
	if b.s.Pool() != nil {
		var role string
		if err := b.s.Pool().QueryRow(context.Background(), `SELECT role FROM users WHERE id = $1`, ownerID).Scan(&role); err == nil && role == "student" {
			_ = classroom.RecordStudentAIUsage(context.Background(), b.s.Pool(), ownerID, b.s.Now(), meta.InputTokens+meta.OutputTokens, meta.CostUsd)
		}
	}
}
