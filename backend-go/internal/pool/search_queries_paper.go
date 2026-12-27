package pool

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const paperQuestionSelectLite = `
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.answer_latex, q.analysis_latex, q.answer_source,
  q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
  q.figure_image_key, q.figure_mode, q.knowledge_points, COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text, (q.embedding IS NOT NULL)::boolean AS has_embedding, q.embedding_space,
  pi.created_at, GREATEST(pi.updated_at, q.updated_at) AS updated_at`

func scanPaperQuestionRow(rows pgx.Rows, extraDst ...any) (PaperQuestionView, error) {
	var (
		v                            PaperQuestionView
		optJSON, structOpt, partsRaw []byte
		diagRaw, kpRaw, rubricRaw    []byte
		hasEmb                       bool
		createdAt, updatedAt         time.Time
	)
	dst := []any{
		&v.ID, &v.PaperID, &v.OwnerID, &v.QuestionID, &v.OrderIndex, &v.No, &v.Kind, &v.MaxScore,
		&v.StemLatex, &optJSON, &structOpt, &v.OptionLayout, &partsRaw,
		&v.AnswerLatex, &v.AnalysisLatex, &v.AnswerSource,
		&v.FigureKind, &diagRaw, &v.FigureSvg, &v.FigureTikz, &v.FigureCaption,
		&v.FigureImageKey, &v.FigureMode, &kpRaw, &rubricRaw,
		&v.NormalizedText, &hasEmb, &v.EmbeddingSpace, &createdAt, &updatedAt,
	}
	dst = append(dst, extraDst...)
	if err := rows.Scan(dst...); err != nil {
		return PaperQuestionView{}, err
	}
	v.OptionsJson = parseStringSliceJSON(optJSON)
	v.StructuredOptions = parseStructuredOptionsJSON(structOpt)
	v.Parts = parsePartsJSON(partsRaw)
	v.DiagramSpec = normalizeDiagramSpecRaw(diagRaw)
	v.KnowledgePoints = parseStringSliceJSON(kpRaw)
	v.Rubric = parseRubricJSON(rubricRaw)
	v.HasEmbedding = hasEmb || v.EmbeddingSpace != ""
	v.CreatedAt = formatTime(createdAt)
	v.UpdatedAt = formatTime(updatedAt)
	return v, nil
}

func (s *Service) queryPaperQuestionKeywordScored(ctx context.Context, ownerID, paperID, cleaned string, limit int) ([]scoredEntry[PaperQuestionView], error) {
	if strings.TrimSpace(cleaned) == "" {
		return nil, nil
	}
	var args []any
	add := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	clauses := []string{"pi.owner_id = " + add(ownerID)}
	if paperID != "" {
		clauses = append(clauses, "pi.paper_id = "+add(paperID))
	}
	matchExpr, scoreExpr := buildKeywordSQL("q.normalized_text", cleaned, add)
	clauses = append(clauses, matchExpr)
	limitParam := add(limit)

	sql := fmt.Sprintf(
		`SELECT %s, (%s) AS _score FROM paper_items pi JOIN questions q ON q.id = pi.question_id AND q.owner_id=pi.owner_id WHERE %s ORDER BY _score DESC, pi.id COLLATE "C" ASC LIMIT %s`,
		paperQuestionSelectLite, scoreExpr, strings.Join(clauses, " AND "), limitParam,
	)
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []scoredEntry[PaperQuestionView]
	for rows.Next() {
		var kw float64
		v, err := scanPaperQuestionRow(rows, &kw)
		if err != nil {
			return nil, err
		}
		out = append(out, scoredEntry[PaperQuestionView]{
			Item:    v,
			Doc:     searchableDoc{ID: v.ID, NormalizedText: v.NormalizedText, StemLatex: v.StemLatex},
			KWScore: clamp01(kw),
		})
	}
	return out, rows.Err()
}

func (s *Service) queryPaperQuestionNearestScored(ctx context.Context, ownerID, paperID, space string, vec []float64, limit int) ([]scoredEntry[PaperQuestionView], error) {
	vecLit := FormatVectorLiteral(vec)
	if vecLit == "" {
		return nil, nil
	}
	var args []any
	add := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	clauses := []string{"pi.owner_id = " + add(ownerID), "q.embedding IS NOT NULL"}
	if paperID != "" {
		clauses = append(clauses, "pi.paper_id = "+add(paperID))
	}
	if space == "" {
		return nil, nil
	}
	clauses = append(clauses, "q.embedding_space = "+add(space))
	vecParam := add(vecLit)
	limitParam := add(limit)

	sql := fmt.Sprintf(
		`SELECT %s, (1 - (q.embedding <=> %s::vector)) AS _sim FROM paper_items pi JOIN questions q ON q.id = pi.question_id AND q.owner_id=pi.owner_id WHERE %s ORDER BY _sim DESC, pi.id COLLATE "C" ASC LIMIT %s`,
		paperQuestionSelectLite, vecParam, strings.Join(clauses, " AND "), limitParam,
	)
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []scoredEntry[PaperQuestionView]
	for rows.Next() {
		var sim float64
		v, err := scanPaperQuestionRow(rows, &sim)
		if err != nil {
			return nil, err
		}
		out = append(out, scoredEntry[PaperQuestionView]{
			Item:   v,
			Doc:    searchableDoc{ID: v.ID, NormalizedText: v.NormalizedText, StemLatex: v.StemLatex},
			SemSim: clampSim(sim),
		})
	}
	return out, rows.Err()
}

func (s *Service) queryPaperQuestionsRecent(ctx context.Context, ownerID, paperID string, limit int) ([]PaperQuestionView, error) {
	var args []any
	add := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	clauses := []string{"pi.owner_id = " + add(ownerID)}
	if paperID != "" {
		clauses = append(clauses, "pi.paper_id = "+add(paperID))
	}
	limitParam := add(limit)
	sql := fmt.Sprintf(
		`SELECT %s FROM paper_items pi JOIN questions q ON q.id = pi.question_id AND q.owner_id=pi.owner_id WHERE %s ORDER BY GREATEST(pi.updated_at, q.updated_at) DESC, pi.id COLLATE "C" ASC LIMIT %s`,
		paperQuestionSelectLite, strings.Join(clauses, " AND "), limitParam,
	)
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []PaperQuestionView
	for rows.Next() {
		v, err := scanPaperQuestionRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}
