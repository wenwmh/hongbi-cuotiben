package extract

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const legacyRiverRunPrefix = "legacy-river-"

var errExtractRunSuperseded = errors.New("paper extraction run superseded by a newer run")

type terminalExtractError struct {
	err error
}

func (e *terminalExtractError) Error() string { return e.err.Error() }
func (e *terminalExtractError) Unwrap() error { return e.err }

func wrapTerminalExtractErr(err error) error {
	if err == nil {
		return nil
	}
	return &terminalExtractError{err: err}
}

func isTerminalExtractErr(err error) bool {
	var te *terminalExtractError
	return errors.As(err, &te)
}

func isTransientExtractDBErr(err error) bool {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "40P01", "40001", "55P03", "57P01", "08003", "08006":
			return true
		}
	}
	return false
}

func parseExtractJobRunID(encoded []byte) string {
	if len(encoded) == 0 {
		return ""
	}
	var raw struct {
		RunID    string `json:"runId"`
		RunIDAlt string `json:"run_id"`
	}
	if json.Unmarshal(encoded, &raw) != nil {
		return ""
	}
	if raw.RunID != "" {
		return raw.RunID
	}
	return raw.RunIDAlt
}

func effectiveExtractJobRunID(encoded []byte, jobID int64) string {
	if id := parseExtractJobRunID(encoded); id != "" {
		return id
	}
	if jobID > 0 {
		return fmt.Sprintf("%s%d", legacyRiverRunPrefix, jobID)
	}
	return ""
}

func (w *ExtractPaperWorker) claimPaperForRun(
	ctx context.Context,
	paperID, expectedRunID, procToken string,
) (sqlcgen.Paper, string, bool, error) {
	var p sqlcgen.Paper
	var activeRunID string
	now := nextMonotonicTime()
	var row pgx.Row
	switch {
	case strings.HasPrefix(expectedRunID, legacyRiverRunPrefix):
		// Deterministic idempotent claim for legacy River jobs without an explicit runId (#103 P0-2).
		row = w.Pool.QueryRow(ctx, `
			UPDATE papers
			SET status = 'extracting',
			    progress_text = $2,
			    error = NULL,
			    extract_run_id = $3,
			    extract_token = $4,
			    updated_at = $5
			WHERE id = $1
			  AND status IN ('queued', 'extracting')
			  AND (extract_run_id IS NULL OR extract_run_id = '' OR extract_run_id = $3)
			RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
			          status, progress_text, error, prompt_template_id, source_kind,
			          created_at, updated_at, COALESCE(extract_run_id, '')`,
			paperID, "正在渲染原卷页面…", expectedRunID, procToken, now,
		)
	case expectedRunID != "":
		row = w.Pool.QueryRow(ctx, `
			UPDATE papers
			SET status = 'extracting',
			    progress_text = $2,
			    error = NULL,
			    extract_token = $3,
			    updated_at = $4
			WHERE id = $1
			  AND status IN ('queued', 'extracting')
			  AND extract_run_id = $5
			RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
			          status, progress_text, error, prompt_template_id, source_kind,
			          created_at, updated_at, COALESCE(extract_run_id, '')`,
			paperID, "正在渲染原卷页面…", procToken, now, expectedRunID,
		)
	default:
		// Direct RunPaper(ctx, paperID) without runId: keep extract_run_id NULL/empty intact, isolate via extract_token.
		row = w.Pool.QueryRow(ctx, `
			UPDATE papers
			SET status = 'extracting',
			    progress_text = $2,
			    error = NULL,
			    extract_token = $3,
			    updated_at = $4
			WHERE id = $1
			  AND status IN ('queued', 'extracting')
			  AND (extract_run_id IS NULL OR extract_run_id = '')
			RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
			          status, progress_text, error, prompt_template_id, source_kind,
			          created_at, updated_at, COALESCE(extract_run_id, '')`,
			paperID, "正在渲染原卷页面…", procToken, now,
		)
	}
	err := row.Scan(
		&p.ID, &p.OwnerID, &p.Title, &p.Subject, &p.SourceFiles, &p.AnswerFiles, &p.PageCount,
		&p.Status, &p.ProgressText, &p.Error, &p.PromptTemplateID, &p.SourceKind,
		&p.CreatedAt, &p.UpdatedAt, &activeRunID,
	)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Paper{}, "", false, nil
		}
		return sqlcgen.Paper{}, "", false, err
	}
	return p, activeRunID, true, nil
}

func (w *ExtractPaperWorker) updateProgressForRun(
	ctx context.Context,
	paperID, runID, procToken string,
	pageCount int32,
	text string,
	pct int,
	stage string,
) {
	var id, progressText string
	var pc int32
	var updatedAt time.Time
	err := w.Pool.QueryRow(ctx, `
		UPDATE papers
		SET page_count = CASE WHEN $2::integer >= 0 THEN $2::integer ELSE page_count END,
		    progress_text = $3,
		    updated_at = $4
		WHERE id = $1
		  AND status = 'extracting'
		  AND COALESCE(extract_run_id, '') = $5
		  AND COALESCE(extract_token, '') = $6
		RETURNING id, page_count, progress_text, updated_at`,
		paperID, pageCount, text, nextMonotonicTime(), runID, procToken,
	).Scan(&id, &pc, &progressText, &updatedAt)
	if err != nil {
		return
	}
	_ = PublishPaperEvent(ctx, w.Pool, PaperEventPayload{
		PaperID: id, Status: "extracting", ProgressText: progressText,
		Progress: pct, Stage: stage, PageCount: pc,
		UpdatedAt: assets.FormatTime(updatedAt),
	})
}

func checkPaperRunOwnershipTx(ctx context.Context, tx pgx.Tx, paperID, runID, procToken string) (bool, error) {
	var status, dbRunID, dbToken string
	err := tx.QueryRow(ctx,
		`SELECT status, COALESCE(extract_run_id, ''), COALESCE(extract_token, '') FROM papers WHERE id = $1`,
		paperID,
	).Scan(&status, &dbRunID, &dbToken)
	if err != nil {
		return false, err
	}
	return status == "extracting" && dbRunID == runID && dbToken == procToken, nil
}

func completePaperForRunTx(
	ctx context.Context,
	tx pgx.Tx,
	paperID, runID, procToken string,
	pageCount int32,
	progressText string,
	stamp time.Time,
) (sqlcgen.Paper, error) {
	var p sqlcgen.Paper
	err := tx.QueryRow(ctx, `
		UPDATE papers
		SET status = 'done',
		    page_count = $2,
		    progress_text = $3,
		    error = NULL,
		    extract_token = NULL,
		    updated_at = $4
		WHERE id = $1
		  AND status = 'extracting'
		  AND COALESCE(extract_run_id, '') = $5
		  AND COALESCE(extract_token, '') = $6
		RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
		          status, progress_text, error, prompt_template_id, source_kind,
		          created_at, updated_at`,
		paperID, pageCount, progressText, stamp, runID, procToken,
	).Scan(
		&p.ID, &p.OwnerID, &p.Title, &p.Subject, &p.SourceFiles, &p.AnswerFiles, &p.PageCount,
		&p.Status, &p.ProgressText, &p.Error, &p.PromptTemplateID, &p.SourceKind,
		&p.CreatedAt, &p.UpdatedAt,
	)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Paper{}, errExtractRunSuperseded
		}
		return sqlcgen.Paper{}, err
	}
	return p, nil
}

func failPaperForRun(
	ctx context.Context,
	pool *pgxpool.Pool,
	paperID, runID, procToken, errMsg string,
	prevUpdated ...time.Time,
) (*sqlcgen.Paper, bool, error) {
	now := nextMonotonicTime(prevUpdated...)
	var row pgx.Row
	switch {
	case procToken != "":
		row = pool.QueryRow(ctx, `
			UPDATE papers
			SET status = 'failed', progress_text = '', error = $2, extract_token = NULL, updated_at = $3
			WHERE id = $1 AND status IN ('queued', 'extracting')
			  AND COALESCE(extract_run_id, '') = $4 AND COALESCE(extract_token, '') = $5
			RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
			          status, progress_text, error, prompt_template_id, source_kind, created_at, updated_at`,
			paperID, errMsg, now, runID, procToken,
		)
	case strings.HasPrefix(runID, legacyRiverRunPrefix):
		row = pool.QueryRow(ctx, `
			UPDATE papers
			SET status = 'failed', progress_text = '', error = $2, extract_token = NULL, updated_at = $3
			WHERE id = $1 AND status IN ('queued', 'extracting')
			  AND (extract_run_id IS NULL OR extract_run_id = '' OR extract_run_id = $4)
			RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
			          status, progress_text, error, prompt_template_id, source_kind, created_at, updated_at`,
			paperID, errMsg, now, runID,
		)
	case runID != "":
		row = pool.QueryRow(ctx, `
			UPDATE papers
			SET status = 'failed', progress_text = '', error = $2, extract_token = NULL, updated_at = $3
			WHERE id = $1 AND status IN ('queued', 'extracting') AND extract_run_id = $4
			RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
			          status, progress_text, error, prompt_template_id, source_kind, created_at, updated_at`,
			paperID, errMsg, now, runID,
		)
	default:
		row = pool.QueryRow(ctx, `
			UPDATE papers
			SET status = 'failed', progress_text = '', error = $2, extract_token = NULL, updated_at = $3
			WHERE id = $1 AND status IN ('queued', 'extracting') AND (extract_run_id IS NULL OR extract_run_id = '')
			RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
			          status, progress_text, error, prompt_template_id, source_kind, created_at, updated_at`,
			paperID, errMsg, now,
		)
	}
	var p sqlcgen.Paper
	err := row.Scan(
		&p.ID, &p.OwnerID, &p.Title, &p.Subject, &p.SourceFiles, &p.AnswerFiles, &p.PageCount,
		&p.Status, &p.ProgressText, &p.Error, &p.PromptTemplateID, &p.SourceKind,
		&p.CreatedAt, &p.UpdatedAt,
	)
	if err != nil {
		if db.IsNotFound(err) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return &p, true, nil
}

// publishCanonicalPagesFromRun promotes this winning run's private rendered pages to canonical
// papers/{paperID}/pages/page-{n}-{full,preview}.jpg keys ONLY while holding LockPaperByID (#103 P0-1).
func publishCanonicalPagesFromRun(ctx context.Context, store storage.Store, pages []renderedPageAsset) error {
	if store == nil {
		return nil
	}
	for _, rp := range pages {
		if rp.WorkFullKey != "" && rp.FullImageKey != "" && rp.WorkFullKey != rp.FullImageKey {
			raw, err := store.Get(ctx, rp.WorkFullKey, maxRenderedPageBytes)
			if err != nil {
				return fmt.Errorf("read run full page %d: %w", rp.PageIndex, err)
			}
			if err := store.Put(ctx, rp.FullImageKey, raw); err != nil {
				return fmt.Errorf("publish canonical full page %d: %w", rp.PageIndex, err)
			}
		}
		if rp.WorkPreviewKey != "" && rp.PreviewImageKey != "" && rp.WorkPreviewKey != rp.PreviewImageKey {
			raw, err := store.Get(ctx, rp.WorkPreviewKey, maxRenderedPageBytes)
			if err != nil {
				return fmt.Errorf("read run preview page %d: %w", rp.PageIndex, err)
			}
			if err := store.Put(ctx, rp.PreviewImageKey, raw); err != nil {
				return fmt.Errorf("publish canonical preview page %d: %w", rp.PageIndex, err)
			}
		}
	}
	return nil
}

func (w *ExtractPaperWorker) cleanupPrivateRunKeys(ctx context.Context, paperID string, keys []string) {
	if w.Store == nil || len(keys) == 0 {
		return
	}
	seen := make(map[string]bool, len(keys))
	for _, k := range keys {
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		if derr := w.Store.Delete(ctx, k); derr != nil && w.Logger != nil {
			w.Logger.Warn("failed to delete private run page asset", "paperId", paperID, "key", k, "err", derr)
		}
	}
}

// isFigureKeyReferenced checks whether a cropped figure key is referenced anywhere in DB.
// Fail-closed: returns true on any marshal/DB error so callers never delete a potentially referenced asset (#106, P2-1).
func isFigureKeyReferenced(ctx context.Context, pool *pgxpool.Pool, key string) bool {
	if pool == nil || key == "" {
		return true
	}
	directProbe, err := json.Marshal([]map[string]string{{"figureImageKey": key}})
	if err != nil {
		return true
	}
	nestedProbe, err := json.Marshal([]map[string]any{
		{"structuredOptions": []map[string]string{{"figureImageKey": key}}},
	})
	if err != nil {
		return true
	}
	var ref bool
	err = pool.QueryRow(ctx, `
		SELECT (
			EXISTS(SELECT 1 FROM questions WHERE figure_image_key = $1) OR
			EXISTS(SELECT 1 FROM questions WHERE jsonb_typeof(structured_options) = 'array' AND structured_options @> $2::jsonb) OR
			EXISTS(SELECT 1 FROM questions WHERE jsonb_typeof(parts) = 'array' AND (parts @> $2::jsonb OR parts @> $3::jsonb)) OR
			EXISTS(SELECT 1 FROM mistakes WHERE figure_image_key = $1) OR
			EXISTS(SELECT 1 FROM spatial_regions WHERE crop_image_key = $1)
		)`,
		key, directProbe, nestedProbe,
	).Scan(&ref)
	if err != nil {
		return true
	}
	return ref
}

// cleanupUnreferencedFigureKeys deletes only keys confirmed to have zero DB references (#106).
func (w *ExtractPaperWorker) cleanupUnreferencedFigureKeys(ctx context.Context, paperID string, keys []string) {
	if w.Store == nil || len(keys) == 0 {
		return
	}
	seen := make(map[string]bool, len(keys))
	for _, k := range keys {
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		if isFigureKeyReferenced(ctx, w.Pool, k) {
			continue
		}
		if derr := w.Store.Delete(ctx, k); derr != nil && w.Logger != nil {
			w.Logger.Warn("failed to delete unreferenced extract figure asset", "paperId", paperID, "key", k, "err", derr)
		}
	}
}
