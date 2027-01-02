package grader

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// loadStandardPages resolves per-slot (PaperItemID) and per-question-no page numbers for
// missing-page omission detection and duplicate-number disambiguation.
// For formal papers it prefers paper_items.source_page (covering text-only questions) and
// falls back to unique paper spatial_regions page indices; for draft batches it reads located
// results from the anchor submission.
func loadStandardPages(ctx context.Context, tx pgx.Tx, b sqlcgen.Batch, formal bool, standards []StandardItem) error {
	query := `SELECT pi.id, pi.no,
        CASE
            WHEN pi.source_page IS NOT NULL AND pi.source_page > 0 THEN pi.source_page
            WHEN count(DISTINCT dp.page_index) = 1 THEN min(dp.page_index)
            ELSE 0
        END::int AS page_num
        FROM paper_items pi
        LEFT JOIN spatial_regions sr
            ON sr.target_id = pi.id
           AND sr.target_type IN ('question_stem_figure', 'option_figure', 'part_figure', 'part_option_figure')
           AND sr.verification_status IN ('verified', 'unverified')
        LEFT JOIN document_pages dp
            ON dp.id = sr.document_page_id
           AND dp.owner_type = 'paper'
           AND dp.owner_id = pi.paper_id
        WHERE pi.paper_id = $1 AND pi.owner_id = $2
        GROUP BY pi.id, pi.no, pi.source_page`
	source, scope := derefStr(b.PaperID), b.OwnerID
	if !formal {
		ds := ParseDraftStandard(b.DraftStandard)
		if ds == nil || ds.SourceSubmissionID == nil {
			return nil
		}
		source, scope = *ds.SourceSubmissionID, b.ID
		query = `SELECT coalesce(r.paper_item_id, r.paper_question_id, ''), r.question_no, r.page
            FROM question_results r
            JOIN submissions s ON s.id = r.submission_id
            WHERE s.id = $1 AND s.batch_id = $2 AND s.status = 'done' AND r.status = 'ok'
              AND r.verdict <> 'review' AND r.score IS NOT NULL AND r.review_hold IS NULL
              AND r.recheck->>'status' IS DISTINCT FROM 'pending'
              AND r.page BETWEEN 1 AND s.page_count AND r.pages @> jsonb_build_array(r.page)`
	}
	rows, err := tx.Query(ctx, query, source, scope)
	if err != nil {
		return err
	}
	defer rows.Close()
	pagesBySlot := make(map[string]int)
	pagesByNorm := make(map[string]int)
	for rows.Next() {
		var slotID, no string
		var page int
		if err := rows.Scan(&slotID, &no, &page); err != nil {
			return err
		}
		if page <= 0 {
			continue
		}
		if sid := strings.TrimSpace(slotID); sid != "" {
			if prev, ok := pagesBySlot[sid]; ok && prev != page {
				pagesBySlot[sid] = 0
			} else if !ok {
				pagesBySlot[sid] = page
			}
		}
		if key := NormalizeQuestionNo(no); key != "" {
			if prev, ok := pagesByNorm[key]; ok && prev != page {
				pagesByNorm[key] = 0
			} else if !ok {
				pagesByNorm[key] = page
			}
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i := range standards {
		if standards[i].Page > 0 {
			continue
		}
		if sid := strings.TrimSpace(standards[i].PaperItemID); sid != "" {
			if pg := pagesBySlot[sid]; pg > 0 {
				standards[i].Page = pg
				continue
			}
		}
		if pg := pagesByNorm[NormalizeQuestionNo(standards[i].No)]; pg > 0 {
			standards[i].Page = pg
		}
	}
	return nil
}
