package pool

import (
	"context"
	"fmt"
	"math"
	"strings"

	"github.com/jackc/pgx/v5"
)

type questionListFilter struct {
	ClassID           string
	PrimaryTopic      string
	Difficulty        string
	Source            string
	PendingVector     bool
	HideTested        bool
	OwnerID           string
	PoolStatus        string
	IncludeIncomplete bool
	Kind              string
	Subject           string
	PaperID           string
	ExcludePaperID    string
	TopicID           string
	Summary           bool
}

const poolQuestionSelectFull = `
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at`

const poolQuestionSelectSummary = `
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, catalog_panels(structured_options), option_layout, catalog_panels(parts),
  ''::text, ''::text AS analysis_latex, answer_source,
  figure_kind, NULL::jsonb AS diagram_spec, NULL::text AS figure_svg, NULL::text AS figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, '[]'::jsonb AS rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at`

func selectColsForQuestions(summary bool) string {
	if summary {
		return poolQuestionSelectSummary
	}
	return poolQuestionSelectFull
}

func buildQuestionWhere(f questionListFilter, args *[]any) []string {
	add := func(v any) string {
		*args = append(*args, v)
		return fmt.Sprintf("$%d", len(*args))
	}
	clauses := []string{"owner_id = " + add(f.OwnerID)}
	if f.PoolStatus != "" {
		clauses = append(clauses, "pool_status = "+add(f.PoolStatus))
	} else if !f.IncludeIncomplete {
		clauses = append(clauses, "pool_status = 'verified'")
	}
	if f.Kind != "" {
		clauses = append(clauses, "kind = "+add(f.Kind))
	}
	if f.Subject != "" {
		clauses = append(clauses, "subject = "+add(f.Subject))
	}
	if f.PaperID != "" {
		clauses = append(clauses, fmt.Sprintf(
			"EXISTS (SELECT 1 FROM paper_items pi WHERE pi.question_id = questions.id AND pi.paper_id = %s)",
			add(f.PaperID),
		))
	}
	if f.ExcludePaperID != "" {
		clauses = append(clauses, fmt.Sprintf(
			"NOT EXISTS (SELECT 1 FROM paper_items pi WHERE pi.question_id = questions.id AND pi.paper_id = %s)",
			add(f.ExcludePaperID),
		))
	}
	if f.TopicID != "" {
		topic := add(f.TopicID)
		clauses = append(clauses, fmt.Sprintf(`(questions.knowledge_points ? %[1]s::text
 OR questions.topic_ids ?| ARRAY(WITH RECURSIVE tree(id) AS (
   SELECT id FROM taxonomy_nodes WHERE owner_id=$1 AND id=%[1]s::text
   UNION SELECT n.id FROM taxonomy_nodes n JOIN tree ON n.parent_id=tree.id WHERE n.owner_id=$1
 ) SELECT id FROM tree)
 OR EXISTS (SELECT 1 FROM topics t WHERE t.owner_id = questions.owner_id AND t.id = %[1]s
            AND questions.knowledge_points ? t.title)
 OR EXISTS (SELECT 1 FROM mistakes m WHERE m.question_id = questions.id AND m.owner_id = questions.owner_id
            AND m.topic_ids @> jsonb_build_array(%[1]s::text)))`, topic))
	}
	if f.PrimaryTopic != "" {
		clauses = append(clauses, "knowledge_points->>0="+add(f.PrimaryTopic))
	}
	if f.Difficulty != "" {
		clauses = append(clauses, "difficulty="+add(f.Difficulty))
	}
	if f.Source != "" {
		clauses = append(clauses, "assessment_source="+add(f.Source))
	}
	if f.PendingVector {
		clauses = append(clauses, pendingSVG)
	}
	if f.HideTested {
		class := ""
		if f.ClassID != "" {
			class = " AND b.class_id=" + add(f.ClassID)
		}
		clauses = append(clauses, "NOT EXISTS (SELECT 1"+completedAssessments+class+")")
	}
	return clauses
}

func escapeLikePattern(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + r.Replace(s) + "%"
}

func buildKeywordSQL(hayExpr, cleaned string, add func(any) string) (matchExpr, scoreExpr string) {
	cleaned = truncateRunes(strings.TrimSpace(cleaned), 400)
	seen := make(map[string]struct{})
	var terms []string
	push := func(t string) {
		if t == "" || len(terms) >= 28 {
			return
		}
		if _, ok := seen[t]; ok {
			return
		}
		seen[t] = struct{}{}
		terms = append(terms, t)
	}
	for _, tok := range strings.Fields(cleaned) {
		if len(terms) >= 24 {
			break
		}
		push(tok)
	}
	var cjkBigrams []string
	for _, seg := range reCJKSegment.FindAllString(cleaned, -1) {
		runes := []rune(seg)
		for i := 0; i < len(runes)-1 && len(cjkBigrams) < 16; i++ {
			cjkBigrams = append(cjkBigrams, string(runes[i:i+2]))
		}
	}
	for _, bg := range cjkBigrams {
		push(bg)
	}
	if len(terms) == 0 {
		push(cleaned)
	}

	hits := make([]string, len(terms))
	hitInts := make([]string, len(terms))
	for i, t := range terms {
		hits[i] = fmt.Sprintf("%s ILIKE %s ESCAPE '\\'", hayExpr, add(escapeLikePattern(t)))
		hitInts[i] = fmt.Sprintf("(%s)::int", hits[i])
	}
	qParam := add(cleaned)
	exactParam := add(escapeLikePattern(cleaned))

	matchExpr = fmt.Sprintf("(%s OR %s %% %s)", strings.Join(hits, " OR "), hayExpr, qParam)
	termRatio := fmt.Sprintf("((%s)::float / %d)", strings.Join(hitInts, "+"), max(1, len(terms)))
	scoreExpr = fmt.Sprintf(
		"LEAST(1.0, GREATEST(0.0, ((%s ILIKE %s ESCAPE '\\')::int * 0.45 + %s * 0.50 + COALESCE(similarity(%s, %s), 0) * 0.35)))",
		hayExpr, exactParam, termRatio, hayExpr, qParam,
	)
	return matchExpr, scoreExpr
}

func scanPoolQuestionRow(rows pgx.Rows, extraDst ...any) (poolQuestionRowFields, error) {
	var r poolQuestionRowFields
	dst := []any{
		&r.ID, &r.OwnerID, &r.PoolStatus, &r.Subject, &r.Kind, &r.DefaultMaxScore, &r.StemLatex,
		&r.OptionsJson, &r.StructuredOptions, &r.OptionLayout, &r.Parts,
		&r.AnswerLatex, &r.AnalysisLatex, &r.AnswerSource,
		&r.FigureKind, &r.DiagramSpec, &r.FigureSvg, &r.FigureTikz, &r.FigureCaption,
		&r.FigureImageKey, &r.FigureMode, &r.KnowledgePoints, &r.Rubric,
		&r.ContentFingerprint, &r.VariantOfID, &r.UsageCount, &r.NormalizedText,
		&r.HasEmbedding, &r.EmbeddingSpace, &r.CreatedAt, &r.UpdatedAt,
	}
	dst = append(dst, extraDst...)
	err := rows.Scan(dst...)
	return r, err
}

func (s *Service) queryQuestionsPage(ctx context.Context, f questionListFilter, limit, offset int) ([]PoolQuestionView, int, error) {
	var args []any
	clauses := buildQuestionWhere(f, &args)
	where := strings.Join(clauses, " AND ")

	var total int
	if err := s.pool.QueryRow(ctx, "SELECT count(*)::int FROM questions WHERE "+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	if total == 0 || offset >= total {
		return []PoolQuestionView{}, total, nil
	}

	pageArgs := append(append([]any(nil), args...), limit, offset)
	sql := fmt.Sprintf(
		`SELECT %s FROM questions WHERE %s ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT $%d OFFSET $%d`,
		selectColsForQuestions(f.Summary), where, len(pageArgs)-1, len(pageArgs),
	)
	rows, err := s.pool.Query(ctx, sql, pageArgs...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	out := make([]PoolQuestionView, 0, limit)
	for rows.Next() {
		r, err := scanPoolQuestionRow(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, buildPoolQuestionView(r, 0, false))
	}
	return out, total, rows.Err()
}

func (s *Service) queryQuestionKeywordScored(ctx context.Context, f questionListFilter, cleaned string, limit int) ([]scoredEntry[PoolQuestionView], error) {
	if strings.TrimSpace(cleaned) == "" {
		return nil, nil
	}
	var args []any
	add := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	clauses := buildQuestionWhere(f, &args)
	matchExpr, scoreExpr := buildKeywordSQL("normalized_text", cleaned, add)
	clauses = append(clauses, matchExpr)
	limitParam := add(limit)

	sql := fmt.Sprintf(
		`SELECT %s, (%s) AS _score FROM questions WHERE %s ORDER BY _score DESC, id COLLATE "C" ASC LIMIT %s`,
		selectColsForQuestions(f.Summary), scoreExpr, strings.Join(clauses, " AND "), limitParam,
	)
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []scoredEntry[PoolQuestionView]
	for rows.Next() {
		var kw float64
		r, err := scanPoolQuestionRow(rows, &kw)
		if err != nil {
			return nil, err
		}
		v := buildPoolQuestionView(r, 0, false)
		out = append(out, scoredEntry[PoolQuestionView]{
			Item:    v,
			Doc:     searchableDoc{ID: v.ID, NormalizedText: v.NormalizedText, StemLatex: v.StemLatex},
			KWScore: clamp01(kw),
		})
	}
	return out, rows.Err()
}

func (s *Service) queryQuestionKeywordPage(
	ctx context.Context, f questionListFilter, cleaned string, excludeIDs []string, limit, offset int,
) ([]scoredEntry[PoolQuestionView], int, error) {
	if strings.TrimSpace(cleaned) == "" {
		return nil, 0, nil
	}
	var args []any
	add := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	clauses := buildQuestionWhere(f, &args)
	matchExpr, scoreExpr := buildKeywordSQL("normalized_text", cleaned, add)
	exactArgIdx := len(args) // exactParam is added last by buildKeywordSQL
	clauses = append(clauses, matchExpr)
	if len(excludeIDs) > 0 {
		clauses = append(clauses, fmt.Sprintf("id <> ALL(%s::text[])", add(excludeIDs)))
	}
	where := strings.Join(clauses, " AND ")

	// Reference exactParam as a no-op text check in count WHERE so every placeholder is typed for PG16.
	countWhere := fmt.Sprintf("%s AND $%d::text IS NOT NULL", where, exactArgIdx)
	var total int
	if err := s.pool.QueryRow(ctx, "SELECT count(*)::int FROM questions WHERE "+countWhere, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	if total == 0 || limit <= 0 || offset >= total {
		return nil, total, nil
	}

	pageArgs := append(append([]any(nil), args...), limit, offset)
	sql := fmt.Sprintf(
		`SELECT %s, (%s) AS _score FROM questions WHERE %s ORDER BY _score DESC, id COLLATE "C" ASC LIMIT $%d OFFSET $%d`,
		selectColsForQuestions(f.Summary), scoreExpr, where, len(pageArgs)-1, len(pageArgs),
	)
	rows, err := s.pool.Query(ctx, sql, pageArgs...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	out := make([]scoredEntry[PoolQuestionView], 0, limit)
	for rows.Next() {
		var kw float64
		r, err := scanPoolQuestionRow(rows, &kw)
		if err != nil {
			return nil, 0, err
		}
		v := buildPoolQuestionView(r, 0, false)
		out = append(out, scoredEntry[PoolQuestionView]{
			Item:    v,
			Doc:     searchableDoc{ID: v.ID, NormalizedText: v.NormalizedText, StemLatex: v.StemLatex},
			KWScore: clamp01(kw),
		})
	}
	return out, total, rows.Err()
}

func (s *Service) queryQuestionNearestScored(
	ctx context.Context, f questionListFilter, space string, vec []float64, limit int,
) ([]scoredEntry[PoolQuestionView], error) {
	vecLit := FormatVectorLiteral(vec)
	if vecLit == "" {
		return nil, nil
	}
	var args []any
	add := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	clauses := buildQuestionWhere(f, &args)
	clauses = append(clauses, "embedding IS NOT NULL")
	if space == "" {
		return nil, nil
	}
	clauses = append(clauses, "embedding_space = "+add(space))
	vecParam := add(vecLit)
	limitParam := add(limit)

	sql := fmt.Sprintf(
		`SELECT %s, (1 - (embedding <=> %s::vector)) AS _sim FROM questions WHERE %s ORDER BY _sim DESC, id COLLATE "C" ASC LIMIT %s`,
		selectColsForQuestions(f.Summary), vecParam, strings.Join(clauses, " AND "), limitParam,
	)
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []scoredEntry[PoolQuestionView]
	for rows.Next() {
		var sim float64
		r, err := scanPoolQuestionRow(rows, &sim)
		if err != nil {
			return nil, err
		}
		v := buildPoolQuestionView(r, 0, false)
		out = append(out, scoredEntry[PoolQuestionView]{
			Item:   v,
			Doc:    searchableDoc{ID: v.ID, NormalizedText: v.NormalizedText, StemLatex: v.StemLatex},
			SemSim: clampSim(sim),
		})
	}
	return out, rows.Err()
}

func clamp01(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func clampSim(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	if v < -1 {
		return -1
	}
	if v > 1 {
		return 1
	}
	return v
}
