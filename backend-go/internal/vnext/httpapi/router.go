// Package httpapi exposes the isolated vNext contract. The embedding process
// supplies verified identities and a service backed by the isolated database.
package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/aiengine"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

type Authenticate func(*http.Request) (service.Actor, bool)
type endpoint func(*http.Request, service.Actor) (any, error)

func New(s *service.Service, auth Authenticate) http.Handler {
	return NewWithEngine(s, auth, nil)
}
func NewWithEngine(s *service.Service, auth Authenticate, engine *aiengine.Engine) http.Handler {
	mux := http.NewServeMux()
	handle := func(pattern string, f endpoint) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			actor, ok := auth(r)
			if !ok || actor.User == "" || actor.Tenant == "" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, 32<<20)
			data, err := f(r, actor)
			if err != nil {
				status := http.StatusInternalServerError
				switch {
				case errors.Is(err, service.ErrForbidden):
					status = http.StatusForbidden
				case errors.Is(err, service.ErrNotFound):
					status = http.StatusNotFound
				case errors.Is(err, service.ErrInvalid):
					status = http.StatusBadRequest
				case errors.Is(err, service.ErrConflict):
					status = http.StatusConflict
				}
				http.Error(w, http.StatusText(status), status)
				return
			}
			if raw, ok := data.([]byte); ok {
				w.Header().Set("Content-Type", http.DetectContentType(raw))
				if r.Method != http.MethodHead {
					_, _ = w.Write(raw)
				}
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if r.Method != http.MethodHead {
				_ = json.NewEncoder(w).Encode(data)
			}
		})
	}
	registerBank(handle, s, engine)
	handle("POST /api/vnext/taxonomy", create(s.CreateNode))
	handle("POST /api/vnext/questions", create(s.SaveQuestion))
	handle("POST /api/vnext/papers", create(s.SavePaper))
	handle("GET /api/vnext/assessments", func(r *http.Request, a service.Actor) (any, error) { return s.Assessments(r.Context(), a) })
	handle("POST /api/vnext/assessments", create(s.CreateAssessment))
	const postPath = "POST /api/vnext/assessments/{id}/"
	const getPath = "GET /api/vnext/assessments/{id}/"
	handle(postPath+"participants", post(s.AddParticipant))
	handle(postPath+"submissions", post(s.Submit))
	handle(postPath+"collection", post(s.Collect))
	handle(postPath+"claim", post(s.Claim))
	handle(postPath+"grades", post(s.Grade))
	handle(postPath+"proposals", post(s.Propose))
	handle(postPath+"undo", post(s.Undo))
	handle(postPath+"decisions", post(s.Decide))
	handle(postPath+"report", post(s.BuildReport))
	handle(postPath+"return", post(s.Return))
	handle(postPath+"withdraw", post(s.Withdraw))
	handle(postPath+"visibility", post(s.SetVisibility))
	handle(postPath+"drills", post(s.RecordDrill))
	handle(getPath+"workspace", get(s.Workspace))
	handle(getPath+"assignment", get(s.Assignment))
	handle(getPath+"feedback", get(s.Feedback))
	handle(getPath+"report", get(s.Report))
	handle(getPath+"pages/{page}", func(r *http.Request, a service.Actor) (any, error) {
		return s.Evidence(r.Context(), a, r.PathValue("id"), r.PathValue("page"))
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		mux.ServeHTTP(w, r)
	})
}

func get[T any](fn func(context.Context, service.Actor, string) (T, error)) endpoint {
	return func(r *http.Request, a service.Actor) (any, error) {
		return fn(r.Context(), a, r.PathValue("id"))
	}
}

func create[T any](fn func(context.Context, service.Actor, T) (service.Receipt, error)) endpoint {
	return post(func(ctx context.Context, a service.Actor, _ string, in T) (service.Receipt, error) {
		return fn(ctx, a, in)
	})
}

func post[T, R any](fn func(context.Context, service.Actor, string, T) (R, error)) endpoint {
	return func(r *http.Request, a service.Actor) (any, error) {
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		var in *T
		if dec.Decode(&in) != nil || in == nil || dec.Decode(new(any)) != io.EOF {
			return nil, service.ErrInvalid
		}
		return fn(r.Context(), a, r.PathValue("id"), *in)
	}
}
