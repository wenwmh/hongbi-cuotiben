package db

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// Keep every writer of a reference out of the check/delete interval. A busy
// database defers collection rather than waiting with a partial set of locks.
const lockAssetReferences = `LOCK TABLE questions, question_figures, question_revisions,
 document_pages, spatial_regions, assignments, assignment_submissions, mistakes,
 submissions, submission_asset_hashes, papers, batches, question_results
 IN SHARE MODE NOWAIT`

// Compare complete JSON string values, including historical and nested keys.
// Page reads can also resolve generated legacy paths without a document_pages row.
const unreferencedKeys = `
WITH candidates AS (SELECT DISTINCT key FROM unnest($1::text[]) key WHERE key<>''),
 payloads AS (
 SELECT jsonb_build_array(figure_image_key,evidence_image_key,panel_evidence,options_json,structured_options,parts) j FROM questions
 UNION ALL SELECT snapshot FROM question_revisions
 UNION ALL SELECT jsonb_build_array(attachments,question_snapshot,question_snapshot_figure_keys) FROM assignments
 UNION ALL SELECT files FROM assignment_submissions
 UNION ALL SELECT to_jsonb(m)-'embedding' FROM mistakes m
 UNION ALL SELECT to_jsonb(s) FROM submissions s
 UNION ALL SELECT jsonb_build_array(source_files,answer_files) FROM papers
 UNION ALL SELECT reference_files FROM batches
 UNION ALL SELECT to_jsonb(r) FROM question_results r
 ),
 refs AS (
 SELECT value #>> '{}' AS key FROM payloads
 CROSS JOIN LATERAL jsonb_path_query(j,'strict $.** ? (@.type() == "string")') value
 UNION ALL SELECT image_key FROM question_figures
 UNION ALL SELECT full_image_key FROM document_pages
 UNION ALL SELECT preview_image_key FROM document_pages
 UNION ALL SELECT crop_image_key FROM spatial_regions
 UNION ALL SELECT asset_key FROM submission_asset_hashes
 ),
 page_sets AS (
 SELECT 'paper' AS kind,id FROM papers WHERE page_count>0
 UNION ALL SELECT 'submission',coalesce(nullif(rendered_page_set_id,''),id) FROM submissions WHERE page_count>0
 )
 SELECT key FROM candidates c WHERE NOT EXISTS (SELECT FROM refs r WHERE r.key=c.key)
 AND NOT EXISTS (SELECT FROM page_sets p WHERE p.id=CASE WHEN starts_with(c.key,'pages/')
 THEN split_part(c.key,'/',3) ELSE split_part(c.key,'/',2) END AND
 (starts_with(c.key,p.kind||'s/'||p.id||'/pages/') OR starts_with(c.key,'pages/'||p.kind||'/'||p.id||'/')))`

func VisitOrphans(ctx context.Context, pool *pgxpool.Pool, keys []string, dryRun bool, visit func(string) error) error {
	if len(keys) == 0 {
		return nil
	}
	if pool == nil {
		return errors.New("asset reference database unavailable")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	if !dryRun {
		if _, err = tx.Exec(ctx, lockAssetReferences); err != nil {
			return err
		}
	}
	rows, err := tx.Query(ctx, unreferencedKeys, keys)
	if err != nil {
		return err
	}
	orphaned, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, key := range orphaned {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := visit(key); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

type protectedStore struct {
	storage.Store
	pool *pgxpool.Pool
}

func (s protectedStore) Delete(ctx context.Context, key string) error {
	return DeleteOrphans(ctx, s.pool, s.Store, []string{key})
}

type protectedReader struct {
	protectedStore
	storage.StreamReader
}

// ProtectStorage also guards cleanup by modules that have their own legacy
// reference queries. Preserve optional streaming for large PDFs.
func ProtectStorage(pool *pgxpool.Pool, store storage.Store) storage.Store {
	if store == nil || pool == nil {
		return store
	}
	guarded := protectedStore{Store: store, pool: pool}
	if reader, ok := store.(storage.StreamReader); ok {
		return protectedReader{guarded, reader}
	}
	return guarded
}

func DeleteOrphans(ctx context.Context, pool *pgxpool.Pool, store storage.Store, keys []string) error {
	switch s := store.(type) {
	case protectedReader:
		store = s.Store
	case protectedStore:
		store = s.Store
	}
	if store == nil {
		return nil
	}
	return VisitOrphans(ctx, pool, keys, false, func(key string) error {
		err := store.Delete(ctx, key)
		if errors.Is(err, storage.ErrNotFound) {
			return nil
		}
		return err
	})
}
