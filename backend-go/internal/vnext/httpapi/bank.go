package httpapi

import (
	"context"
	"net/http"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/aiengine"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

func registerBank(handle func(string, endpoint), s *service.Service, engine *aiengine.Engine) {
	library := func(ctx context.Context, a service.Actor, id string) (service.Bank, error) {
		data, err := s.Library(ctx, a, id)
		if err == nil && engine != nil {
			for i := range data.Questions {
				if err = engine.Decorate(ctx, a, &data.Questions[i]); err != nil {
					break
				}
			}
		}
		return data, err
	}
	handle("GET /api/vnext/library", get(library))
	handle("GET /api/vnext/pages/{id}", get(s.LibraryPage))
	handle("POST /api/vnext/questions/{id}/tags", post(func(ctx context.Context, a service.Actor, id string, in service.TagChange) (service.BankQuestion, error) {
		q, err := s.ChangeTags(ctx, a, id, in)
		if err == nil && engine != nil {
			err = engine.Decorate(ctx, a, &q)
		}
		return q, err
	}))
	change := func(ctx context.Context, a service.Actor, id string, apply func() error) (service.BankQuestion, error) {
		if engine == nil {
			return service.BankQuestion{}, service.ErrConflict
		}
		if err := apply(); err != nil {
			return service.BankQuestion{}, err
		}
		data, err := library(ctx, a, id)
		if err != nil {
			return service.BankQuestion{}, err
		}
		return data.Questions[0], nil
	}
	handle("POST /api/vnext/questions/{id}/figure-decisions", post(func(ctx context.Context, a service.Actor, id string, in service.Decision) (service.BankQuestion, error) {
		return change(ctx, a, id, func() error { return engine.Resolve(ctx, a, id, in) })
	}))
	handle("POST /api/vnext/questions/{id}/figure-redraw", post(func(ctx context.Context, a service.Actor, id string, in aiengine.RedrawTarget) (service.BankQuestion, error) {
		return change(ctx, a, id, func() error { return engine.Redraw(ctx, a, id, in) })
	}))
	mistakes := func(self bool) endpoint {
		return func(r *http.Request, a service.Actor) (any, error) {
			q := r.URL.Query()
			f := service.MistakeFilter{Term: q.Get("term_id"), Source: q.Get("source")}
			if f.Source == "" {
				f.Source = "all"
			}
			return s.Mistakes(r.Context(), a, f, r.PathValue("id"), self)
		}
	}
	handle("GET /api/vnext/mistakes/hub", mistakes(false))
	handle("GET /api/vnext/mistakes/students/{id}", mistakes(false))
	handle("GET /api/vnext/student/mistakes", mistakes(true))
	handle("POST /api/vnext/mistakes/review-papers", post(s.ReviewPaper))
	handle("POST /api/vnext/mistakes/personal-drills", post(s.PersonalDrill))
	handle("POST /api/vnext/student/mistakes/{id}/mastery", post(s.Mastery))
}
