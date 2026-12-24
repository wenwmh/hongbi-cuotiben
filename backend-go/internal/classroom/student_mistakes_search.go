package classroom

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
)

var (
	reCJKToken  = regexp.MustCompile(`[\x{4e00}-\x{9fff}]{2,}`)
	reMathToken = regexp.MustCompile(`(?i)\\[a-z]+|[a-z0-9_]+(?:\^[0-9]+)?`)
)

func (s *Service) keywordSearchStudentMistakes(
	ctx context.Context,
	studentID string,
	hasFav, favVal bool,
	rawQ, cleanedQ string,
) ([]sqlcgen.GetMistakeLiteByIDRow, map[string]*MistakeMatchMeta, error) {
	qRunes := []rune(strings.TrimSpace(cleanedQ))
	if len(qRunes) > 400 {
		qRunes = qRunes[:400]
	}
	cleaned := string(qRunes)
	if cleaned == "" {
		return nil, nil, nil
	}
	tokens := strings.Fields(cleaned)
	if len(tokens) > 24 {
		tokens = tokens[:24]
	}
	var terms []string
	seen := make(map[string]bool)
	pushTerm := func(t string) {
		k := strings.ToLower(t)
		if k != "" && !seen[k] && len(terms) < 28 {
			seen[k] = true
			terms = append(terms, t)
		}
	}
	for _, tok := range tokens {
		pushTerm(tok)
	}
	for _, seg := range reCJKToken.FindAllString(cleaned, -1) {
		rs := []rune(seg)
		for i := 0; i < len(rs)-1; i++ {
			pushTerm(string(rs[i : i+2]))
		}
	}
	escapeLike := func(v string) string {
		return "%" + strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(v) + "%"
	}

	args := []any{studentID}
	param := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	conds := []string{"m.owner_id = $1"}
	if hasFav {
		conds = append(conds, "m.favorite = "+param(favVal))
	}
	hay := "(m.title || ' ' || m.normalized_text)"
	hits := make([]string, len(terms))
	hitSum := make([]string, len(terms))
	for i, t := range terms {
		p := param(escapeLike(t))
		hits[i] = hay + " ILIKE " + p
		hitSum[i] = "(" + hits[i] + ")::int"
	}
	exactP := param(escapeLike(cleaned))
	qP := param(cleaned)
	conds = append(conds, "("+strings.Join(hits, " OR ")+" OR "+hay+" % "+qP+")")
	denom := max(1, len(terms))
	scoreExpr := fmt.Sprintf("LEAST(1.0, GREATEST(0.0, ((%s ILIKE %s)::int * 0.45 + ((%s)::float / %d) * 0.50 + COALESCE(similarity(%s, %s), 0) * 0.35)))",
		hay, exactP, strings.Join(hitSum, "+"), denom, hay, qP)

	sqlStr := fmt.Sprintf(`SELECT
		m.id, m.owner_id, m.question_result_id, m.paper_question_id, m.question_id,
		m.title, m.stem_latex, m.student_wrong_latex, m.analysis_latex,
		m.figure_svg, m.figure_image_key, m.figure_mode, m.topic_ids,
		m.favorite, m.mastered, m.corrections, m.similar_items,
		m.attempt_count, m.history_result_ids, m.normalized_text,
		(m.embedding IS NOT NULL)::boolean AS has_embedding,
		m.embedding_space, m.created_at, m.updated_at, (%s)::float8 AS _score
		FROM mistakes m WHERE %s ORDER BY _score DESC, m.id COLLATE "C" ASC LIMIT 200`,
		scoreExpr, strings.Join(conds, " AND "))

	pgRows, err := s.pool.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, nil, err
	}
	defer pgRows.Close()

	var out []sqlcgen.GetMistakeLiteByIDRow
	meta := make(map[string]*MistakeMatchMeta)
	for pgRows.Next() {
		var r sqlcgen.GetMistakeLiteByIDRow
		var kwScore float64
		if err := pgRows.Scan(
			&r.ID, &r.OwnerID, &r.QuestionResultID, &r.PaperQuestionID, &r.QuestionID,
			&r.Title, &r.StemLatex, &r.StudentWrongLatex, &r.AnalysisLatex,
			&r.FigureSvg, &r.FigureImageKey, &r.FigureMode, &r.TopicIds,
			&r.Favorite, &r.Mastered, &r.Corrections, &r.SimilarItems,
			&r.AttemptCount, &r.HistoryResultIds, &r.NormalizedText,
			&r.HasEmbedding, &r.EmbeddingSpace, &r.CreatedAt, &r.UpdatedAt, &kwScore,
		); err != nil {
			return nil, nil, err
		}
		out = append(out, r)
		meta[r.ID] = scoreKeywordMeta(r, kwScore, rawQ, cleaned)
	}
	return out, meta, pgRows.Err()
}

func scoreKeywordMeta(m sqlcgen.GetMistakeLiteByIDRow, kwScore float64, rawQ, normQ string) *MistakeMatchMeta {
	tLow := strings.ToLower(m.Title)
	hayLow := strings.ToLower(m.Title + " " + m.NormalizedText + " " + m.StemLatex)
	cLow, rLow := strings.ToLower(normQ), strings.ToLower(rawQ)
	exactTitle := (cLow != "" && strings.Contains(tLow, cLow)) || (rLow != "" && strings.Contains(tLow, rLow))
	exactPhrase := exactTitle || (cLow != "" && strings.Contains(hayLow, cLow)) || (rLow != "" && strings.Contains(hayLow, rLow))

	var cands []string
	for _, p := range strings.Fields(normQ) {
		if len([]rune(p)) >= 2 {
			cands = append(cands, p)
		}
	}
	for _, seg := range reCJKToken.FindAllString(normQ, -1) {
		rs := []rune(seg)
		for i := 0; i <= len(rs)-2 && len(cands) < 32; i++ {
			cands = append(cands, string(rs[i:i+2]))
		}
	}
	for _, tok := range reMathToken.FindAllString(normQ, -1) {
		if len([]rune(tok)) >= 2 {
			cands = append(cands, tok)
		}
	}
	sort.Slice(cands, func(i, j int) bool { return len([]rune(cands[i])) > len([]rune(cands[j])) })
	matched := []string{}
	for _, term := range cands {
		if strings.Contains(hayLow, strings.ToLower(term)) && !containsStr(matched, term) {
			matched = append(matched, term)
			if len(matched) >= 8 {
				break
			}
		}
	}
	score := 45 + math.Min(28, kwScore*32)
	switch {
	case exactTitle:
		score = 92 + math.Min(8, kwScore*8)
	case exactPhrase:
		score = 86 + math.Min(10, kwScore*10)
	case len(matched) >= 2:
		score = 68 + math.Min(20, kwScore*20)
	}
	sc := int(math.Round(math.Max(0, math.Min(100, score))))
	tier, label := "low", "弱相关"
	switch {
	case sc >= 85:
		tier, label = "exact", "精准命中"
	case sc >= 65:
		tier, label = "high", "高度相关"
	case sc >= 42:
		tier, label = "medium", "语义相关"
	}
	return &MistakeMatchMeta{Score: sc, Tier: tier, Label: label, Channels: []string{"keyword"}, MatchedTerms: matched}
}
