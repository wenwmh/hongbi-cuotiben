package httpx

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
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

type m3aStudentFlight struct {
	id        uint64
	studentID string
	consumed  bool
}

type m3aBridge struct {
	s          *Server
	mu         sync.Mutex
	seq        uint64
	byRouteCtx map[*chi.Context]uint64
	flights    map[uint64]*m3aStudentFlight
	flightOrd  []uint64
}

func newM3ABridge(s *Server) *m3aBridge {
	return &m3aBridge{
		s:          s,
		byRouteCtx: make(map[*chi.Context]uint64),
		flights:    make(map[uint64]*m3aStudentFlight),
	}
}

func (b *m3aBridge) registerStudentFlight(rctx *chi.Context, studentID string) {
	if rctx == nil || strings.TrimSpace(studentID) == "" {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.seq++
	id := b.seq
	b.byRouteCtx[rctx] = id
	b.flights[id] = &m3aStudentFlight{id: id, studentID: studentID}
	b.flightOrd = append(b.flightOrd, id)
}

func (b *m3aBridge) clearStudentFlight(rctx *chi.Context) {
	if rctx == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	id, ok := b.byRouteCtx[rctx]
	if !ok {
		return
	}
	delete(b.byRouteCtx, rctx)
	delete(b.flights, id)
	for i, fid := range b.flightOrd {
		if fid == id {
			b.flightOrd = append(b.flightOrd[:i], b.flightOrd[i+1:]...)
			break
		}
	}
}

func (b *m3aBridge) consumePendingStudentUsage(studentID string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, id := range b.flightOrd {
		if fl := b.flights[id]; fl != nil && !fl.consumed && fl.studentID == studentID {
			fl.consumed = true
			return
		}
	}
}

func (b *m3aBridge) takePendingStudentForBilling(billingOwnerID string) string {
	b.mu.Lock()
	var cands []uint64
	for _, id := range b.flightOrd {
		fl := b.flights[id]
		if fl == nil || fl.consumed {
			continue
		}
		if fl.studentID == billingOwnerID {
			fl.consumed = true
			b.mu.Unlock()
			return fl.studentID
		}
		cands = append(cands, id)
	}
	candStudents := make([]string, 0, len(cands))
	for _, id := range cands {
		candStudents = append(candStudents, b.flights[id].studentID)
	}
	b.mu.Unlock()

	if len(cands) == 0 || b.s.Pool() == nil {
		return ""
	}
	for i, sid := range candStudents {
		if b.studentCanBillTeacher(sid, billingOwnerID) {
			b.mu.Lock()
			if fl := b.flights[cands[i]]; fl != nil && !fl.consumed {
				fl.consumed = true
				b.mu.Unlock()
				return sid
			}
			b.mu.Unlock()
		}
	}
	return ""
}

func (b *m3aBridge) studentCanBillTeacher(studentID, teacherID string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var linked bool
	err := b.s.Pool().QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM memberships mem JOIN classes c ON c.id = mem.class_id
			WHERE mem.student_id = $1 AND c.owner_id = $2
		) OR EXISTS (
			SELECT 1 FROM mistakes m
			LEFT JOIN question_results qr ON qr.id = m.question_result_id
			LEFT JOIN submissions sub ON sub.id = qr.submission_id AND sub.student_id = $1
			LEFT JOIN batches bt ON bt.id = sub.batch_id
			LEFT JOIN paper_items pi ON pi.id = m.paper_question_id
			LEFT JOIN questions q ON q.id = m.question_id
			WHERE m.owner_id = $1 AND $2 IN (bt.owner_id, pi.owner_id, q.owner_id)
		)`, studentID, teacherID).Scan(&linked)
	return err == nil && linked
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
	b.registerStudentFlight(chi.RouteContext(r.Context()), a.ID)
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
		rctx := chi.RouteContext(r.Context())
		defer b.clearStudentFlight(rctx)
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
	b.consumePendingStudentUsage(studentID)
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
	if sid := b.takePendingStudentForBilling(strings.TrimSpace(ownerID)); sid != "" {
		b.RecordStudentAuxUsage(sid, ownerID, meta)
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
