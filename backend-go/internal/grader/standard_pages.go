package grader

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// The legacy paper view has no page column. Use only a unique stem location
// on this paper, or a located answer from this batch's draft anchor.
func loadStandardPages(ctx context.Context, tx pgx.Tx, b sqlcgen.Batch, formal bool, standards []StandardItem) error {
	query := `SELECT pi.no, min(dp.page_index)
        FROM paper_items pi
        JOIN spatial_regions sr ON sr.target_id=pi.id AND sr.target_type='question_stem_figure'
        JOIN document_pages dp ON dp.id=sr.document_page_id AND dp.owner_type='paper' AND dp.owner_id=pi.paper_id
        WHERE pi.paper_id=$1 AND pi.owner_id=$2 AND sr.verification_status IN ('verified','unverified')
        GROUP BY pi.no HAVING count(DISTINCT dp.page_index)=1`
	source, scope := derefStr(b.PaperID), b.OwnerID
	if !formal {
		ds := ParseDraftStandard(b.DraftStandard)
		if ds == nil || ds.SourceSubmissionID == nil {
			return nil
		}
		source, scope = *ds.SourceSubmissionID, b.ID
		query = `SELECT r.question_no,r.page FROM question_results r
            JOIN submissions s ON s.id=r.submission_id
            WHERE s.id=$1 AND s.batch_id=$2 AND s.status='done' AND r.status='ok'
            AND r.verdict<>'review' AND r.score IS NOT NULL AND r.review_hold IS NULL AND r.recheck->>'status' IS DISTINCT FROM 'pending'
            AND r.page BETWEEN 1 AND s.page_count AND r.pages @> jsonb_build_array(r.page)`
	}
	rows, err := tx.Query(ctx, query, source, scope)
	if err != nil {
		return err
	}
	defer rows.Close()
	pages := make(map[string]int)
	for rows.Next() {
		var no string
		var page int
		if err := rows.Scan(&no, &page); err != nil {
			return err
		}
		key := NormalizeQuestionNo(no)
		if previous, ok := pages[key]; ok && previous != page {
			page = 0
		}
		pages[key] = page
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i := range standards {
		if standards[i].Page == 0 {
			standards[i].Page = pages[NormalizeQuestionNo(standards[i].No)]
		}
	}
	return nil
}
