package prompts

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts/sqlcgen"
)

// Delete atomically removes a custom prompt template and cascades NULL cleanup across
// batches, papers, and owner's users.prefs in strict lock order:
// prompt_templates -> batches (id ASC) -> papers (id ASC) -> users.
func (s *Service) Delete(ctx context.Context, actor Actor, id string) error {
	if IsBuiltinID(id) {
		return errForbidden("系统内置预设模板不可删除")
	}

	return s.withTx(ctx, func(q *sqlcgen.Queries) error {
		live, err := q.LockPromptTemplateByID(ctx, id)
		if err != nil {
			if db.IsNotFound(err) {
				return errNotFound("记录不存在")
			}
			return err
		}
		if live.OwnerID != actor.ID && actor.Role != "admin" {
			return errForbidden("没有权限")
		}

		// 1. Lock and clear matching batches in ascending ID order.
		batchIDs, err := q.ListBatchIDsByOwnerAndPromptTemplate(ctx, sqlcgen.ListBatchIDsByOwnerAndPromptTemplateParams{
			OwnerID:          live.OwnerID,
			PromptTemplateID: &live.ID,
		})
		if err != nil {
			return err
		}
		for _, bid := range batchIDs {
			locked, lockErr := q.LockBatchByID(ctx, bid)
			if lockErr != nil {
				if db.IsNotFound(lockErr) {
					continue
				}
				return lockErr
			}
			if locked.PromptTemplateID != nil && *locked.PromptTemplateID == live.ID {
				if err := q.ClearBatchPromptTemplate(ctx, locked.ID); err != nil {
					return err
				}
			}
		}

		// 2. Lock and clear matching papers in ascending ID order.
		paperIDs, err := q.ListPaperIDsByOwnerAndPromptTemplate(ctx, sqlcgen.ListPaperIDsByOwnerAndPromptTemplateParams{
			OwnerID:          live.OwnerID,
			PromptTemplateID: &live.ID,
		})
		if err != nil {
			return err
		}
		now := s.nowFn().UTC().Truncate(time.Millisecond)
		for _, pid := range paperIDs {
			locked, lockErr := q.LockPaperByID(ctx, pid)
			if lockErr != nil {
				if db.IsNotFound(lockErr) {
					continue
				}
				return lockErr
			}
			if locked.PromptTemplateID != nil && *locked.PromptTemplateID == live.ID {
				if err := q.ClearPaperPromptTemplate(ctx, sqlcgen.ClearPaperPromptTemplateParams{
					ID:        locked.ID,
					UpdatedAt: now,
				}); err != nil {
					return err
				}
			}
		}

		// 3. Lock owner user row last and remove stale default prompt references from prefs.
		ownerRow, err := q.LockUserPrefsByID(ctx, live.OwnerID)
		if err != nil && !db.IsNotFound(err) {
			return err
		}
		if err == nil {
			nextPrefs, changed, stripErr := stripPromptFromUserPrefs(ownerRow.Prefs, live.ID)
			if stripErr != nil {
				return stripErr
			}
			if changed {
				if err := q.UpdateUserPrefs(ctx, sqlcgen.UpdateUserPrefsParams{
					ID:    ownerRow.ID,
					Prefs: nextPrefs,
				}); err != nil {
					return err
				}
			}
		}

		return q.DeletePromptTemplate(ctx, live.ID)
	})
}

func stripPromptFromUserPrefs(raw []byte, templateID string) ([]byte, bool, error) {
	if len(raw) == 0 {
		return raw, false, nil
	}
	var m map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&m); err != nil || m == nil {
		return raw, false, nil
	}
	changed := false
	for _, key := range []string{"defaultGradePromptId", "defaultExtractPromptId"} {
		if v, ok := m[key].(string); ok && v == templateID {
			delete(m, key)
			changed = true
		}
	}
	if !changed {
		return raw, false, nil
	}
	encoded, err := json.Marshal(m)
	if err != nil {
		return nil, false, err
	}
	return encoded, true, nil
}

// utf16Len returns JavaScript string.length and reports valid UTF-8.
func utf16Len(s string) (int, bool) {
	if !utf8.ValidString(s) {
		return 0, false
	}
	units := 0
	for _, r := range s {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		units += rl
	}
	return units, true
}

func sliceUTF16(s string, maxUnits int) string {
	var b strings.Builder
	units := 0
	for _, r := range s {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		if units+rl > maxUnits {
			break
		}
		b.WriteRune(r)
		units += rl
	}
	return b.String()
}
