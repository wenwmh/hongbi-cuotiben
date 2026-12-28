package pool

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

type scopeSQL struct {
	from, where, occurrences string
	args                     []any
}

func (q *scopeSQL) add(value any) string {
	q.args = append(q.args, value)
	return fmt.Sprintf("$%d", len(q.args))
}

// Same predicate for all four shortlists and the final read. Only a teacher
// scope joins paper titles. The student path never joins a private question.
func (p searchPlan) scopeSQL() scopeSQL {
	var q scopeSQL
	if p.corpus == "mistakes" {
		q.from = " FROM search_documents d JOIN mistakes src ON src.id=d.source_id AND src.owner_id=d.owner_id"
		q.where = "d.kind='mistakes' AND d.owner_id=" + q.add(p.filter.OwnerID)
		q.occurrences = "'[]'::jsonb"
		if p.ClassID != "" {
			class := q.add(p.ClassID)
			q.where += ` AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(
 coalesce(src.history_result_ids,'[]') || jsonb_build_array(src.question_result_id)) refs(result_id)
 JOIN question_results qr ON qr.id=refs.result_id JOIN submissions s ON s.id=qr.submission_id
 JOIN batches b ON b.id=s.batch_id JOIN classes c ON c.id=b.class_id AND c.owner_id=b.owner_id
 LEFT JOIN assignments a ON a.batch_id=b.id
 WHERE c.id=` + class + `
 AND (c.owner_id=src.owner_id OR (s.student_id=src.owner_id AND s.status='done' AND qr.status='ok'
 AND qr.recheck->>'status' IS DISTINCT FROM 'pending'` + history.StudentVisibilitySQL + `)))`
		}
	} else {
		clauses := buildQuestionWhere(p.filter, &q.args)
		if p.variantID != "" {
			clauses = append(clauses, variantCompatibility(q.add(p.variantID)))
		}
		q.from = " FROM search_documents d JOIN (SELECT id,owner_id,stem_latex FROM questions WHERE " + strings.Join(clauses, " AND ") + ") src ON src.id=d.source_id AND src.owner_id=d.owner_id"
		q.where = "d.kind='questions' AND d.owner_id=$1"
		occ := ` FROM paper_items pi JOIN papers pp ON pp.id=pi.paper_id AND pp.owner_id=pi.owner_id
 WHERE pi.question_id=d.source_id AND pi.owner_id=d.owner_id AND pp.status='done'`
		if p.PaperID != "" {
			occ += " AND pi.paper_id=" + q.add(p.PaperID)
		}
		if p.ClassID != "" && p.Intent != "variant" {
			occ += ` AND EXISTS(SELECT 1 FROM batches b JOIN classes c ON c.id=b.class_id AND c.owner_id=b.owner_id
 WHERE b.paper_id=pi.paper_id AND b.owner_id=pi.owner_id AND c.id=` + q.add(p.ClassID) + ")"
		}
		if p.Scope == "occurrences" || p.PaperID != "" || p.ClassID != "" && p.Intent != "variant" {
			q.where += " AND EXISTS(SELECT 1" + occ + ")"
		}
		q.occurrences = `coalesce((SELECT jsonb_agg(jsonb_build_object('itemId',pi.id,'paperId',pi.paper_id,'no',pi.no,'title',pp.title)
 ORDER BY pi.paper_id,pi.order_index,pi.id)` + occ + "),'[]'::jsonb)"
	}
	q.where += " AND d.part_key=''"
	if len(p.Exclude) > 0 {
		q.where += " AND NOT(d.source_id=ANY(" + q.add(p.Exclude) + "::text[]))"
	}
	if p.seedHash != "" && p.Intent == "variant" {
		q.where += " AND d.input_hash<>" + q.add(p.seedHash)
	}
	if (p.Intent == "original" || p.Intent == "duplicate") && len(p.doc.Keys) > 0 {
		q.where += " AND (d.math_keys @> " + q.add(p.doc.Keys) + "::text[] OR strpos(search_normalize(src.stem_latex)," + q.add(p.doc.Text) + ")>0)"
	}
	return q
}

// Match category and ordered part kinds before any shortlist or page limit.
// Missing part kinds in legacy data default to written, as in parsePartsJSON.
func variantCompatibility(seed string) string {
	return "NOT " + pendingSVG + ` AND EXISTS (
 SELECT 1 FROM questions seed WHERE seed.id=` + seed + ` AND seed.owner_id=questions.owner_id
 AND questions.subject=seed.subject AND questions.kind=seed.kind
 AND (seed.kind<>'written' OR (questions.stem_latex ~ '求证|证明|证得')=(seed.stem_latex ~ '求证|证明|证得'))
 AND jsonb_typeof(questions.parts)='array' AND jsonb_typeof(seed.parts)='array'
 AND ARRAY(SELECT coalesce(nullif(part->>'kind',''),'written') FROM jsonb_path_query(questions.parts,'$[*]') part)
   = ARRAY(SELECT coalesce(nullif(part->>'kind',''),'written') FROM jsonb_path_query(seed.parts,'$[*]') part))`
}

// Apply the same SVG sanitization and nested option rules as paper assembly.
// Check only media-bearing candidates once, outside the concurrent recall queries.
func (s *Service) excludeUnusableFigures(ctx context.Context, p *searchPlan) error {
	ctx, cancel := context.WithTimeout(ctx, searchQueryTimeout)
	defer cancel()
	q := p.scopeSQL()
	rows, err := s.pool.Query(ctx, `SELECT f.id,f.stem_latex,f.figure_kind,f.option_layout,
 coalesce(f.figure_image_key,''),coalesce(f.figure_svg,''),coalesce(f.figure_tikz,''),
 nullif(f.diagram_spec,'null'::jsonb) IS NOT NULL,f.structured_options,f.parts`+q.from+
		` JOIN questions f ON f.id=src.id WHERE `+q.where+`
 AND (f.figure_kind<>'none' OR f.parts @? '$[*].figureKind')`, q.args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var media exports.ExportQuestion
		var opts, parts []byte
		if err := rows.Scan(&media.ID, &media.StemLatex, &media.FigureKind, &media.OptionLayout,
			&media.FigureImageKey, &media.FigureSVG, &media.FigureTikZ, &media.HasDiagramSpec, &opts, &parts); err != nil {
			return err
		}
		if json.Unmarshal(opts, &media.StructuredOptions) != nil || json.Unmarshal(parts, &media.Parts) != nil || media.AssemblyVectorProblem() != "" {
			p.Exclude = append(p.Exclude, media.ID)
		}
	}
	return rows.Err()
}
