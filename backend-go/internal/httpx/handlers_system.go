package httpx

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/migrate"
)

const defaultReadyProbeTimeout = 2 * time.Second

// LivenessResponse is returned by GET /api/health and GET /api/livez.
// Keeps {ok: true} backward-compatible with existing frontend/CLI callers without touching downstream dependencies.
type LivenessResponse struct {
	OK     bool   `json:"ok"`
	Status string `json:"status"`
}

// ReadyComponents summarizes sanitized dependency health states (never exposing DSNs, paths, or raw errors).
type ReadyComponents struct {
	VNext    string `json:"vnext"`
	Postgres string `json:"postgres"`
	PyTools  string `json:"pyTools"`
	River    string `json:"river"`
}

// ReadyResponse is returned by GET /api/ready (and GET /api/readyz): 200 OK when ready, 503 when degraded.
type ReadyResponse struct {
	OK         bool            `json:"ok"`
	Status     string          `json:"status"`
	Components ReadyComponents `json:"components"`
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) error {
	WriteJSON(w, http.StatusOK, LivenessResponse{
		OK:     true,
		Status: "live",
	})
	return nil
}

func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) error {
	timeout := s.readyTimeout
	if timeout <= 0 {
		timeout = defaultReadyProbeTimeout
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()

	s.riverMu.RLock()
	riverFn := s.riverCheck
	s.riverMu.RUnlock()

	var (
		wg         sync.WaitGroup
		vnextState = "unavailable"
		pgState    = "unavailable"
		pyState    = "unavailable"
		riverState = "unavailable"
	)

	wg.Add(4)
	go func() {
		defer wg.Done()
		if err := s.vnext.Ready(ctx); err == nil {
			vnextState = "ok"
		} else {
			s.logger.Warn("readiness probe: vNext unavailable", "timedOut", errors.Is(err, context.DeadlineExceeded))
		}
	}()
	go func() {
		defer wg.Done()
		if err := s.probePostgresReady(ctx); err == nil {
			pgState = "ok"
		} else {
			s.logger.Warn("readiness probe: postgres unavailable", "timedOut", errors.Is(err, context.DeadlineExceeded))
		}
	}()
	go func() {
		defer wg.Done()
		if err := s.probePyToolsReady(ctx); err == nil {
			pyState = "ok"
		} else {
			s.logger.Warn("readiness probe: py-tools unavailable", "timedOut", errors.Is(err, context.DeadlineExceeded))
		}
	}()
	go func() {
		defer wg.Done()
		if err := s.probeRiverReady(ctx, riverFn); err == nil {
			riverState = "ok"
		} else {
			s.logger.Warn("readiness probe: river unavailable", "timedOut", errors.Is(err, context.DeadlineExceeded))
		}
	}()
	wg.Wait()

	allOK := vnextState == "ok" && pgState == "ok" && pyState == "ok" && riverState == "ok"
	status := http.StatusOK
	label := "ready"
	if !allOK {
		status = http.StatusServiceUnavailable
		label = "degraded"
	}
	WriteJSON(w, status, ReadyResponse{
		OK:     allOK,
		Status: label,
		Components: ReadyComponents{
			VNext:    vnextState,
			Postgres: pgState,
			PyTools:  pyState,
			River:    riverState,
		},
	})
	return nil
}

// Ready probes the pool used by the mounted vNext routes.
func (v *VNext) Ready(ctx context.Context) error {
	if v == nil || v.pool == nil {
		return errors.New("vNext is not mounted")
	}
	return migrate.Ready(ctx, v.pool)
}

func (s *Server) probePostgresReady(ctx context.Context) error {
	if s.pool == nil {
		return errors.New("postgres pool not configured")
	}
	var one int
	return s.pool.QueryRow(ctx, "SELECT 1").Scan(&one)
}

func (s *Server) probePyToolsReady(ctx context.Context) error {
	if s.pyTools == nil {
		return errors.New("py-tools client not configured")
	}
	return s.pyTools.Health(ctx)
}

func (s *Server) probeRiverReady(ctx context.Context, fn func(context.Context) error) error {
	if fn != nil {
		return fn(ctx)
	}
	if s.pool == nil {
		return errors.New("river pool not configured")
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, "SELECT to_regclass('river_migration') IS NOT NULL").Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return errors.New("river schema not migrated")
	}
	var count int
	if err := s.pool.QueryRow(ctx, "SELECT count(*) FROM river_migration").Scan(&count); err != nil {
		return err
	}
	if count <= 0 {
		return errors.New("river schema empty")
	}
	return nil
}

func (s *Server) handleBrand(w http.ResponseWriter, _ *http.Request) error {
	WriteJSON(w, http.StatusOK, s.brandResolver())
	return nil
}
