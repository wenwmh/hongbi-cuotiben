package httpx

import (
	"context"
	"net/http"
	"time"
)

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) error {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	if err := s.pool.Ping(ctx); err != nil {
		s.logger.Error("healthcheck database ping failed", "err", err)
		WriteJSON(w, http.StatusServiceUnavailable, errorEnvelope{Error: "数据库不可用"})
		return nil
	}
	WriteJSON(w, http.StatusOK, OKResponse{OK: true})
	return nil
}

func (s *Server) handleBrand(w http.ResponseWriter, _ *http.Request) error {
	WriteJSON(w, http.StatusOK, s.brandResolver())
	return nil
}
