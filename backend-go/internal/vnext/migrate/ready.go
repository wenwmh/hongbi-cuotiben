package migrate

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"sync"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/schema"
)

// Cache the embedded history, never the state of the live database.
var expectedHistory = sync.OnceValues(func() ([]string, error) {
	files, err := schema.Files.ReadDir(".")
	if err != nil {
		return nil, err
	}
	var history []string
	for _, file := range files {
		body, err := schema.Files.ReadFile(file.Name())
		if err != nil {
			return nil, err
		}
		history = append(history, fmt.Sprintf("%s:%x", file.Name(), sha256.Sum256(body)))
	}
	return history, nil
})

// Ready verifies the live migration ledger and read access for the four landing
// pages in one round trip, without scanning any application data.
func Ready(ctx context.Context, pool *pgxpool.Pool) error {
	history, err := expectedHistory()
	if err != nil {
		return err
	}
	var ready bool
	err = pool.QueryRow(ctx, `SELECT
		ARRAY(SELECT name || ':' || digest FROM public.hongbi_vnext_migrations ORDER BY name) = $1::text[]
		AND EXISTS (SELECT FROM public.ai_schema WHERE version = 1)
		AND to_regclass('public.hongbi_migrations') IS NULL
		AND (SELECT bool_and(has_table_privilege('public.' || relation, 'SELECT'))
			FROM unnest(ARRAY[
				'tenants', 'users', 'classes', 'memberships', 'academic_terms', 'legacy_class_links',
				'authorization_scopes', 'assessments', 'assessment_details', 'assessment_participants',
				'submissions', 'decision_cards', 'taxonomy_nodes', 'bank_heads', 'question_tags', 'face_panels',
				'questions', 'question_revisions', 'review_heads', 'bank_tags', 'question_faces',
				'student_mistakes', 'student_mistake_occurrences', 'visible_mistakes'
			]) AS relation)`, history).Scan(&ready)
	if err != nil {
		return err
	}
	if !ready {
		return errors.New("vNext migration history or required relations unavailable")
	}
	return nil
}
