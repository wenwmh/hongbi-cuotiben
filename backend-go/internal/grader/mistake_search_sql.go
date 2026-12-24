package grader

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

const (
	localSemanticThreshold    = 0.22
	externalSemanticThreshold = 0.35
	semanticHardFloor         = 0.12
)

var (
	cjkSegRe    = regexp.MustCompile(`[\p{Han}]{2,}`)
	mathTokenRe = regexp.MustCompile(`(?i)\\[a-z]+|[a-z0-9_]+(?:\^[0-9]+)?`)
)

// MistakeSearchFilter scopes mistake retrieval.
type MistakeSearchFilter struct {
	OwnerID        string
	TopicID        string
	ClassID        string
	StudentID      string
	Favorite       *bool
	Mastered       *bool
	EmbeddingSpace string
}

type scoredMistakeRow struct {
	row       mistakeDBRow
	score     float64
	matchMeta MistakeMatchMeta
}

const mistakeLiteSelectCols = `m.id, m.owner_id, m.question_result_id, m.paper_question_id, m.question_id,
m.title, m.stem_latex, m.student_wrong_latex, m.analysis_latex, m.figure_svg, m.figure_image_key,
m.figure_mode, m.topic_ids, m.favorite, m.mastered, m.corrections, m.similar_items, m.attempt_count,
m.history_result_ids, m.normalized_text, (m.embedding IS NOT NULL)::boolean AS has_embedding,
m.embedding_space, m.created_at, m.updated_at`

func buildMistakeWhere(f MistakeSearchFilter, args *[]any) []string {
	addParam := func(v any) string {
		*args = append(*args, v)
		return fmt.Sprintf("$%d", len(*args))
	}
	conds := []string{"m.owner_id = " + addParam(f.OwnerID)}
	if f.Favorite != nil {
		conds = append(conds, "m.favorite = "+addParam(*f.Favorite))
	}
	if f.Mastered != nil {
		conds = append(conds, "m.mastered = "+addParam(*f.Mastered))
	}
	if f.TopicID != "" {
		b, _ := json.Marshal([]string{f.TopicID})
		conds = append(conds, "m.topic_ids @> "+addParam(string(b))+"::jsonb")
	}
	if f.ClassID != "" || f.StudentID != "" {
		subConds := []string{
			"qr.id = m.question_result_id",
			"s.id = qr.submission_id",
			"b.id = s.batch_id",
			"b.owner_id = m.owner_id",
		}
		if f.ClassID != "" {
			subConds = append(subConds, "b.class_id = "+addParam(f.ClassID))
		}
		if f.StudentID != "" {
			subConds = append(subConds, "s.student_id = "+addParam(f.StudentID))
		}
		conds = append(conds, "EXISTS (SELECT 1 FROM question_results qr JOIN submissions s ON s.id = qr.submission_id JOIN batches b ON b.id = s.batch_id WHERE "+strings.Join(subConds, " AND ")+")")
	}
	return conds
}

func escapeLikePattern(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + r.Replace(s) + "%"
}

func scanMistakeRow(scan func(...any) error, extra ...any) (mistakeDBRow, error) {
	var r mistakeDBRow
	dest := []any{
		&r.ID, &r.OwnerID, &r.QuestionResultID, &r.PaperQuestionID, &r.QuestionID,
		&r.Title, &r.StemLatex, &r.StudentWrongLatex, &r.AnalysisLatex, &r.FigureSvg, &r.FigureImageKey,
		&r.FigureMode, &r.TopicIDs, &r.Favorite, &r.Mastered, &r.Corrections, &r.SimilarItems, &r.AttemptCount,
		&r.HistoryResultIDs, &r.NormalizedText, &r.HasEmbedding, &r.EmbeddingSpace, &r.CreatedAt, &r.UpdatedAt,
	}
	dest = append(dest, extra...)
	if err := scan(dest...); err != nil {
		return mistakeDBRow{}, err
	}
	return r, nil
}

func (s *Service) keywordScoredMistakes(ctx context.Context, f MistakeSearchFilter, cleaned string, limit int) ([]scoredMistakeRow, error) {
	cleaned = strings.TrimSpace(cleaned)
	if cleaned == "" {
		return nil, nil
	}
	if len([]rune(cleaned)) > 400 {
		cleaned = string([]rune(cleaned)[:400])
	}
	tokens := uniqueStrings(strings.Fields(cleaned))
	if len(tokens) > 24 {
		tokens = tokens[:24]
	}
	var cjkBigrams []string
	for _, seg := range cjkSegRe.FindAllString(cleaned, -1) {
		rs := []rune(seg)
		for i := 0; i < len(rs)-1 && len(cjkBigrams) < 16; i++ {
			cjkBigrams = append(cjkBigrams, string(rs[i:i+2]))
		}
	}
	terms := uniqueStrings(append(tokens, uniqueStrings(cjkBigrams)...))
	if len(terms) > 28 {
		terms = terms[:28]
	}
	if len(terms) == 0 {
		terms = []string{cleaned}
	}

	var args []any
	conds := buildMistakeWhere(f, &args)
	addParam := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	hay := "(m.title || ' ' || m.normalized_text)"
	hits := make([]string, 0, len(terms))
	hitInts := make([]string, 0, len(terms))
	for _, t := range terms {
		expr := hay + " ILIKE " + addParam(escapeLikePattern(t))
		hits = append(hits, expr)
		hitInts = append(hitInts, "("+expr+")::int")
	}
	exactP := addParam(escapeLikePattern(cleaned))
	qP := addParam(cleaned)
	matchExpr := "(" + strings.Join(hits, " OR ") + " OR " + hay + " % " + qP + ")"
	termRatio := fmt.Sprintf("((%s)::float / %d)", strings.Join(hitInts, "+"), max(1, len(terms)))
	scoreExpr := fmt.Sprintf(
		"LEAST(1.0, GREATEST(0.0, ((%s ILIKE %s)::int * 0.45 + %s * 0.50 + COALESCE(similarity(%s, %s), 0) * 0.35)))",
		hay, exactP, termRatio, hay, qP,
	)
	conds = append(conds, matchExpr)
	limP := addParam(limit)

	query := "SELECT " + mistakeLiteSelectCols + ", (" + scoreExpr + ") AS _score FROM mistakes m WHERE " +
		strings.Join(conds, " AND ") + " ORDER BY _score DESC, m.id COLLATE \"C\" ASC LIMIT " + limP
	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []scoredMistakeRow
	for rows.Next() {
		var sc float64
		r, err := scanMistakeRow(rows.Scan, &sc)
		if err != nil {
			return nil, err
		}
		if math.IsNaN(sc) || math.IsInf(sc, 0) {
			sc = 0
		}
		out = append(out, scoredMistakeRow{row: r, score: sc})
	}
	return out, rows.Err()
}

func (s *Service) nearestScoredMistakes(ctx context.Context, f MistakeSearchFilter, vec []float32, limit int) ([]scoredMistakeRow, error) {
	if len(vec) != agent.EmbeddingDim {
		return nil, nil
	}
	var args []any
	conds := buildMistakeWhere(f, &args)
	addParam := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	conds = append(conds, "m.embedding IS NOT NULL")
	if f.EmbeddingSpace != "" {
		conds = append(conds, "m.embedding_space = "+addParam(f.EmbeddingSpace))
	}
	vecP := addParam(formatVectorLiteral(vec))
	limP := addParam(limit)
	query := "SELECT " + mistakeLiteSelectCols + ", (1 - (m.embedding <=> " + vecP + "::vector))::float8 AS _sim " +
		"FROM mistakes m WHERE " + strings.Join(conds, " AND ") +
		" ORDER BY m.embedding <=> " + vecP + "::vector ASC, m.id COLLATE \"C\" ASC LIMIT " + limP
	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []scoredMistakeRow
	for rows.Next() {
		var sim float64
		r, err := scanMistakeRow(rows.Scan, &sim)
		if err != nil {
			return nil, err
		}
		if math.IsNaN(sim) || math.IsInf(sim, 0) {
			sim = 0
		}
		sim = max(-1.0, min(1.0, sim))
		out = append(out, scoredMistakeRow{row: r, score: sim})
	}
	return out, rows.Err()
}

func (s *Service) listFilteredMistakesLite(ctx context.Context, f MistakeSearchFilter, limit int) ([]mistakeDBRow, error) {
	var args []any
	conds := buildMistakeWhere(f, &args)
	args = append(args, limit)
	query := "SELECT " + mistakeLiteSelectCols + " FROM mistakes m WHERE " + strings.Join(conds, " AND ") +
		" ORDER BY m.created_at DESC, m.id COLLATE \"C\" ASC LIMIT " + fmt.Sprintf("$%d", len(args))
	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []mistakeDBRow
	for rows.Next() {
		r, err := scanMistakeRow(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func clampScore100(v float64) int {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return max(0, min(100, int(math.Round(v))))
}

func matchTierFromScore(score int) (string, string) {
	switch {
	case score >= 85:
		return "exact", "精准命中"
	case score >= 65:
		return "high", "高度相关"
	case score >= 42:
		return "medium", "语义相关"
	default:
		return "low", "弱相关"
	}
}

func extractSearchTerms(rawQ, normQ string) []string {
	var cands []string
	push := func(s string) {
		t := strings.TrimSpace(s)
		rl := len([]rune(t))
		if rl >= 2 && rl <= 60 {
			cands = append(cands, t)
		}
	}
	tNorm := strings.TrimSpace(normQ)
	tRaw := strings.TrimSpace(rawQ)
	if len([]rune(tRaw)) <= 24 {
		push(tRaw)
	}
	if len([]rune(tNorm)) <= 24 {
		push(tNorm)
	}
	for _, part := range strings.Fields(tNorm) {
		if len([]rune(part)) >= 2 {
			push(part)
		}
	}
	for _, seg := range cjkSegRe.FindAllString(tNorm, -1) {
		rs := []rune(seg)
		if len(rs) <= 12 {
			push(seg)
		}
		if len(rs) >= 4 {
			for i := 0; i <= len(rs)-3 && len(cands) < 32; i++ {
				push(string(rs[i : i+3]))
			}
		}
		if len(rs) >= 3 {
			for i := 0; i <= len(rs)-2 && len(cands) < 44; i++ {
				push(string(rs[i : i+2]))
			}
		}
	}
	for _, tok := range mathTokenRe.FindAllString(tNorm, -1) {
		if len([]rune(tok)) >= 2 {
			push(tok)
		}
	}
	if len(cands) == 0 && len([]rune(tNorm)) == 1 {
		cands = append(cands, tNorm)
	}
	sort.SliceStable(cands, func(i, j int) bool {
		return len([]rune(cands[i])) > len([]rune(cands[j]))
	})
	seen := make(map[string]bool)
	var out []string
	for _, t := range cands {
		k := strings.ToLower(t)
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, t)
	}
	return out
}

func analyzeMistakeMatches(row mistakeDBRow, rawQ, normQ string) ([]string, bool, bool) {
	body := row.NormalizedText
	if body == "" {
		body = row.StemLatex
	}
	titleLower := strings.ToLower(row.Title)
	hayLower := strings.ToLower(row.Title + " " + body + " " + row.StemLatex)
	cleanLower := strings.ToLower(strings.TrimSpace(normQ))
	rawLower := strings.ToLower(strings.TrimSpace(rawQ))

	exactTitle := (cleanLower != "" && strings.Contains(titleLower, cleanLower)) ||
		(rawLower != "" && strings.Contains(titleLower, rawLower))
	exactPhrase := exactTitle ||
		(cleanLower != "" && strings.Contains(hayLower, cleanLower)) ||
		(rawLower != "" && strings.Contains(hayLower, rawLower))

	matched := make([]string, 0, 8)
	for _, term := range extractSearchTerms(rawQ, normQ) {
		tl := strings.ToLower(term)
		if !strings.Contains(hayLower, tl) {
			continue
		}
		sub := false
		for _, ex := range matched {
			if strings.Contains(strings.ToLower(ex), tl) {
				sub = true
				break
			}
		}
		if sub {
			continue
		}
		matched = append(matched, term)
		if len(matched) >= 8 {
			break
		}
	}
	return matched, exactTitle, exactPhrase
}

func scoreKeywordMistake(row mistakeDBRow, kwScore float64, rawQ, normQ string) scoredMistakeRow {
	matched, exactTitle, exactPhrase := analyzeMistakeMatches(row, rawQ, normQ)
	var sc int
	switch {
	case exactTitle:
		sc = clampScore100(92 + min(8.0, kwScore*8))
	case exactPhrase:
		sc = clampScore100(86 + min(10.0, kwScore*10))
	case len(matched) >= 2:
		sc = clampScore100(68 + min(20.0, kwScore*20))
	default:
		sc = clampScore100(45 + min(28.0, kwScore*32))
	}
	tier, label := matchTierFromScore(sc)
	return scoredMistakeRow{
		row:   row,
		score: float64(sc),
		matchMeta: MistakeMatchMeta{
			Score: sc, Tier: tier, Label: label,
			Channels: []string{"keyword"}, MatchedTerms: matched,
		},
	}
}
