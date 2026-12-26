-- name: AddEvidenceUnit :exec
INSERT INTO evidence_units (tenant_id,revision_id,evidence_unit_id,page_id,region_id,segment_no,bounds)
VALUES ($1,$2,$3,$4,$5,$6,$7);

-- name: AddIllustrationAsset :exec
INSERT INTO illustration_assets (tenant_id,asset_key,sha256,approved_by) VALUES ($1,$2,$3,$4);

-- name: AddQuestionFigure :exec
INSERT INTO question_figures (tenant_id,revision_id,figure_id,scope,part_id,option_key,panel_index,
    panel_label,figure_kind,carrier,svg_content,raster_asset_key,python_source,evidence_unit_id,provenance)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15);

-- name: ListQuestionFigures :many
SELECT f.* FROM question_figures f LEFT JOIN question_parts p USING (tenant_id,revision_id,part_id)
WHERE f.tenant_id=$1 AND f.revision_id=$2
ORDER BY p.position NULLS FIRST, f.option_key NULLS FIRST, f.panel_index;
