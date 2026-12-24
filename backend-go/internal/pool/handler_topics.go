package pool

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

type topicTitlePayload struct {
	Title *string `json:"title"`
}

func toTopicView(t sqlcgen.Topic) TopicView {
	return TopicView{
		ID:        t.ID,
		OwnerID:   t.OwnerID,
		Title:     t.Title,
		CreatedAt: formatTime(t.CreatedAt),
	}
}

func (s *Service) handleListTopics(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	targetOwnerID := actor.ID
	if classID := strings.TrimSpace(r.URL.Query().Get("classId")); classID != "" {
		if !validateID(classID) {
			return errBad("数据校验失败")
		}
		cls, err := s.q.GetClassOwnerByID(r.Context(), classID)
		if err != nil {
			if db.IsNotFound(err) {
				return errNotFound("记录不存在")
			}
			return err
		}
		if err := requireOwnerOrAdmin(actor, cls.OwnerID); err != nil {
			return err
		}
		targetOwnerID = cls.OwnerID
	}

	rows, err := s.q.ListTopicsByOwner(r.Context(), targetOwnerID)
	if err != nil {
		return err
	}
	out := make([]TopicView, 0, len(rows))
	for _, t := range rows {
		out = append(out, toTopicView(t))
	}
	s.bridge.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Service) handleCreateTopic(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var payload topicTitlePayload
	if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &payload); err != nil {
		return err
	}
	if payload.Title == nil {
		return errBad("数据校验失败")
	}
	title, ok := validSafeTrimmed(*payload.Title, 1, 200)
	if !ok {
		return errBad("数据校验失败")
	}

	created, err := s.q.CreateTopic(r.Context(), sqlcgen.CreateTopicParams{
		ID:        uuid.NewString(),
		OwnerID:   actor.ID,
		Title:     title,
		CreatedAt: s.nowFn().UTC().Truncate(time.Millisecond),
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusCreated, toTopicView(created))
	return nil
}

func (s *Service) handlePatchTopic(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	tid := chi.URLParam(r, "id")
	if !validateID(tid) {
		return errBad("数据校验失败")
	}
	var payload topicTitlePayload
	if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &payload); err != nil {
		return err
	}
	if payload.Title == nil {
		return errBad("数据校验失败")
	}
	title, ok := validSafeTrimmed(*payload.Title, 1, 200)
	if !ok {
		return errBad("数据校验失败")
	}

	// Pre-check ownership lock-free before acquiring FOR UPDATE row locks.
	pre, err := s.q.GetTopicByID(r.Context(), tid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, pre.OwnerID); err != nil {
		return err
	}

	updated, err := withLockOrderRetry(r.Context(), func() (sqlcgen.Topic, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return sqlcgen.Topic{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		t, err := qtx.LockTopicByID(r.Context(), tid)
		if err != nil {
			if db.IsNotFound(err) {
				return sqlcgen.Topic{}, errNotFound("记录不存在")
			}
			return sqlcgen.Topic{}, err
		}
		if err := requireOwnerOrAdmin(actor, t.OwnerID); err != nil {
			return sqlcgen.Topic{}, err
		}
		row, err := qtx.UpdateTopicTitle(r.Context(), sqlcgen.UpdateTopicTitleParams{
			ID:    t.ID,
			Title: title,
		})
		if err != nil {
			return sqlcgen.Topic{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return sqlcgen.Topic{}, err
		}
		return row, nil
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, toTopicView(updated))
	return nil
}

func (s *Service) handleDeleteTopic(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	tid := chi.URLParam(r, "id")
	if !validateID(tid) {
		return errBad("数据校验失败")
	}

	// Pre-check ownership lock-free before acquiring FOR UPDATE row locks.
	pre, err := s.q.GetTopicByID(r.Context(), tid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, pre.OwnerID); err != nil {
		return err
	}

	_, err = withLockOrderRetry(r.Context(), func() (struct{}, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return struct{}{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		t, err := qtx.LockTopicByID(r.Context(), tid)
		if err != nil {
			if db.IsNotFound(err) {
				return struct{}{}, errNotFound("记录不存在")
			}
			return struct{}{}, err
		}
		if err := requireOwnerOrAdmin(actor, t.OwnerID); err != nil {
			return struct{}{}, err
		}

		// Lock affected mistakes in strict COLLATE "C" order and strip topic_ids JSONB reference.
		needle, _ := json.Marshal([]string{t.ID})
		affected, err := qtx.LockMistakesWithTopic(r.Context(), sqlcgen.LockMistakesWithTopicParams{
			OwnerID: t.OwnerID,
			Column2: needle,
		})
		if err != nil {
			return struct{}{}, err
		}
		for _, m := range affected {
			ids := parseStringSliceJSON(m.TopicIds)
			filtered := make([]string, 0, len(ids))
			changed := false
			for _, id := range ids {
				if id == t.ID {
					changed = true
					continue
				}
				filtered = append(filtered, id)
			}
			if !changed {
				continue
			}
			if err := qtx.UpdateMistakeTopicIDs(r.Context(), sqlcgen.UpdateMistakeTopicIDsParams{
				ID:        m.ID,
				TopicIds:  marshalJSONArray(filtered),
				UpdatedAt: nextUpdatedAt(s.nowFn, m.UpdatedAt),
			}); err != nil {
				return struct{}{}, err
			}
		}

		if err := qtx.DeleteTopicByID(r.Context(), t.ID); err != nil {
			return struct{}{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, nil
	})
	if err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
