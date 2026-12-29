package db

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// PruneStaleSpatialRegions compares regions with the persisted panels in the
// writer's transaction. The evidence trigger may already have moved a crop out
// of the public fields. Removed panels and replaced crops still expire.
func PruneStaleSpatialRegions(ctx context.Context, tx pgx.Tx, questionID string, targets []string, paperID string) error {
	_, err := tx.Exec(ctx, `
 WITH panels AS MATERIALIZED (
   SELECT p.panel, p.media, p.vector_only AND passive_svg(p.media->>'figureSvg') AS has_vector,
     CASE WHEN p.panel='stem' THEN q.evidence_image_key ELSE q.panel_evidence->>p.panel END AS evidence
   FROM questions q CROSS JOIN LATERAL question_panels(q) p WHERE q.id=$1
 ), current_keys AS (
   SELECT CASE WHEN panel LIKE '%/option/%' THEN
     split_part(panel,'/option/',1) || '/option/' || upper(trim(media->>'key'))
     ELSE panel END AS panel,
     has_vector, coalesce(nullif(media->>'figureImageKey',''),
       CASE WHEN has_vector THEN nullif(evidence,'') END) AS key
   FROM panels
 )
 DELETE FROM spatial_regions sr
 WHERE sr.target_id=ANY($2::text[]) AND sr.target_id<>''
   AND ($3::text='' OR EXISTS (SELECT FROM document_pages dp WHERE dp.id=sr.document_page_id
                             AND dp.owner_type='paper' AND dp.owner_id=$3))
   AND sr.target_type IN ('question_stem_figure','option_figure','part_figure','part_option_figure')
   AND NOT EXISTS (
     SELECT FROM current_keys c WHERE
       ((nullif(sr.crop_image_key,'') IS NULL AND (c.key IS NOT NULL OR c.has_vector))
         OR c.key=sr.crop_image_key)
       AND c.panel=CASE sr.target_type
         WHEN 'question_stem_figure' THEN 'stem'
         WHEN 'option_figure' THEN 'stem/option/' || upper(trim(sr.sub_key))
         WHEN 'part_figure' THEN 'part/' || trim(sr.sub_key)
         WHEN 'part_option_figure' THEN 'part/' || trim(split_part(sr.sub_key,':',1))
           || '/option/' || upper(trim(split_part(sr.sub_key,':',2)))
       END
   )`, questionID, targets, paperID)
	return err
}
