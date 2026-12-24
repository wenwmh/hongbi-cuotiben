package pool

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const paperQuestionSelectLite = `
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at`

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
	clauses := []string{"owner_id = " + add(ownerID)}
	if paperID != "" {
		clauses = append(clauses, "paper_id = "+add(paperID))
	}
	matchExpr, scoreExpr := buildKeywordSQL("normalized_text", cleaned, add)
	clauses = append(clauses, matchExpr)
	limitParam := add(limit)

	sql := fmt.Sprintf(
		`SELECT %s, (%s) AS _score FROM paper_questions WHERE %s ORDER BY _score DESC, id COLLATE "C" ASC LIMIT %s`,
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
	clauses := []string{"owner_id = " + add(ownerID), "embedding IS NOT NULL"}
	if paperID != "" {
		clauses = append(clauses, "paper_id = "+add(paperID))
	}
	if space != "" {
		clauses = append(clauses, "embedding_space = "+add(space))
	}
	vecParam := add(vecLit)
	limitParam := add(limit)

	sql := fmt.Sprintf(
		`SELECT %s, (1 - (embedding <=> %s::vector)) AS _sim FROM paper_questions WHERE %s ORDER BY embedding <=> %s::vector, id COLLATE "C" ASC LIMIT %s`,
		paperQuestionSelectLite, vecParam, strings.Join(clauses, " AND "), vecParam, limitParam,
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
	clauses := []string{"owner_id = " + add(ownerID)}
	if paperID != "" {
		clauses = append(clauses, "paper_id = "+add(paperID))
	}
	limitParam := add(limit)
	sql := fmt.Sprintf(
		`SELECT %s FROM paper_questions WHERE %s ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT %s`,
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
