package mistakes

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var (
	reCJKSeg        = regexp.MustCompile(`[\x{4e00}-\x{9fff}]{2,}`)
	reMathWordToken = regexp.MustCompile(`(?i)\\[a-z]+|[a-z0-9_]+(?:\^[0-9]+)?`)
)

func (s *Service) keywordSearchMistakes(
	ctx context.Context, ownerID, topicID, classID, studentID string,
	hasFav, favVal, hasMast, mastVal bool, rawQ, cleanedQ string, limit int,
) ([]mistakeRow, map[string]*MistakeMatchMeta, error) {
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
	var cjkBigrams []string
	for _, seg := range reCJKSeg.FindAllString(cleaned, -1) {
		rs := []rune(seg)
		for i := 0; i < len(rs)-1 && len(cjkBigrams) < 16; i++ {
			cjkBigrams = append(cjkBigrams, string(rs[i:i+2]))
		}
	}
	terms := uniquePreserveOrder(append(tokens, cjkBigrams...), 28)
	escapeLike := func(v string) string {
		r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
		return "%" + r.Replace(v) + "%"
	}

	args := []any{ownerID}
	param := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	conds := []string{"m.owner_id = $1"}
	if topicID != "" {
		conds = append(conds, "m.topic_ids @> "+param(string(mustJSON([]string{topicID})))+"::jsonb")
	}
	if hasFav {
		conds = append(conds, "m.favorite = "+param(favVal))
	}
	if hasMast {
		conds = append(conds, "m.mastered = "+param(mastVal))
	}
	if classID != "" || studentID != "" {
		sub := []string{"qr.id = m.question_result_id", "b.owner_id = $1"}
		if classID != "" {
			sub = append(sub, "b.class_id = "+param(classID))
		}
		if studentID != "" {
			sub = append(sub, "s.student_id = "+param(studentID))
		}
		conds = append(conds, "EXISTS (SELECT 1 FROM question_results qr JOIN submissions s ON s.id = qr.submission_id JOIN batches b ON b.id = s.batch_id WHERE "+strings.Join(sub, " AND ")+")")
	}

	hay := "(m.title || ' ' || m.normalized_text)"
	hits := make([]string, len(terms))
	hitSum := make([]string, len(terms))
	for i, t := range terms {
		p := param(escapeLike(t))
		hits[i] = hay + " ILIKE " + p
		hitSum[i] = "(" + hits[i] + ")::int"
	}
	exactParam := param(escapeLike(cleaned))
	qParam := param(cleaned)
	conds = append(conds, "("+strings.Join(hits, " OR ")+" OR "+hay+" % "+qParam+")")
	termDenom := len(terms)
	if termDenom < 1 {
		termDenom = 1
	}
	scoreExpr := fmt.Sprintf("LEAST(1.0, GREATEST(0.0, ((%s ILIKE %s)::int * 0.45 + ((%s)::float / %d) * 0.50 + COALESCE(similarity(%s, %s), 0) * 0.35)))",
		hay, exactParam, strings.Join(hitSum, "+"), termDenom, hay, qParam)

	sqlStr := fmt.Sprintf(`SELECT
		m.id, m.owner_id, m.question_result_id, m.paper_question_id, m.question_id,
		m.title, m.stem_latex, m.student_wrong_latex, m.analysis_latex,
		m.figure_svg, m.figure_image_key, m.figure_mode, m.topic_ids,
		m.favorite, m.mastered, m.corrections, m.similar_items,
		m.attempt_count, m.history_result_ids, m.normalized_text,
		(m.embedding IS NOT NULL)::boolean AS has_embedding,
		m.embedding_space, m.created_at, m.updated_at, (%s)::float8 AS _score
		FROM mistakes m WHERE %s ORDER BY _score DESC, m.id COLLATE "C" ASC LIMIT %s`,
		scoreExpr, strings.Join(conds, " AND "), param(limit))

	pgRows, err := s.pool.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, nil, err
	}
	defer pgRows.Close()

	var out []mistakeRow
	meta := make(map[string]*MistakeMatchMeta)
	for pgRows.Next() {
		var r mistakeRow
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
		meta[r.ID] = buildKeywordMatchMeta(r, kwScore, rawQ, cleaned)
	}
	return out, meta, pgRows.Err()
}

func buildKeywordMatchMeta(r mistakeRow, kwScore float64, rawQ, normQ string) *MistakeMatchMeta {
	tLow := strings.ToLower(r.Title)
	hayLow := strings.ToLower(r.Title + " " + r.NormalizedText + " " + r.StemLatex)
	cLow, rLow := strings.ToLower(normQ), strings.ToLower(rawQ)
	exactTitle := (cLow != "" && strings.Contains(tLow, cLow)) || (rLow != "" && strings.Contains(tLow, rLow))
	exactPhrase := exactTitle || (cLow != "" && strings.Contains(hayLow, cLow)) || (rLow != "" && strings.Contains(hayLow, rLow))

	var matched []string
	for _, term := range extractSearchTerms(rawQ, normQ) {
		low := strings.ToLower(term)
		if !strings.Contains(hayLow, low) {
			continue
		}
		dup := false
		for _, ex := range matched {
			if strings.Contains(strings.ToLower(ex), low) {
				dup = true
				break
			}
		}
		if !dup {
			matched = append(matched, term)
			if len(matched) >= 8 {
				break
			}
		}
	}
	if matched == nil {
		matched = []string{}
	}
	var score float64
	switch {
	case exactTitle:
		score = 92 + math.Min(8, kwScore*8)
	case exactPhrase:
		score = 86 + math.Min(10, kwScore*10)
	case len(matched) >= 2:
		score = 68 + math.Min(20, kwScore*20)
	default:
		score = 45 + math.Min(28, kwScore*32)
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

func extractSearchTerms(rawQ, normQ string) []string {
	var cands []string
	push := func(s string) {
		t := strings.TrimSpace(s)
		if l := len([]rune(t)); l >= 2 && l <= 60 {
			cands = append(cands, t)
		}
	}
	if len([]rune(rawQ)) <= 24 {
		push(rawQ)
	}
	if len([]rune(normQ)) <= 24 {
		push(normQ)
	}
	for _, p := range strings.Fields(normQ) {
		push(p)
	}
	for _, seg := range reCJKSeg.FindAllString(normQ, -1) {
		rs := []rune(seg)
		if len(rs) <= 12 {
			push(seg)
		}
		for i := 0; i <= len(rs)-3 && len(cands) < 32; i++ {
			push(string(rs[i : i+3]))
		}
		for i := 0; i <= len(rs)-2 && len(cands) < 44; i++ {
			push(string(rs[i : i+2]))
		}
	}
	for _, tok := range reMathWordToken.FindAllString(normQ, -1) {
		push(tok)
	}
	sort.Slice(cands, func(i, j int) bool { return len([]rune(cands[i])) > len([]rune(cands[j])) })
	return uniquePreserveOrder(cands, 48)
}

func uniqueSorted(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func uniquePreserveOrder(in []string, maxLen int) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		k := strings.ToLower(s)
		if k == "" {
			continue
		}
		if _, ok := seen[k]; ok {
			continue
		}
		seen[k] = struct{}{}
		out = append(out, s)
		if len(out) >= maxLen {
			break
		}
	}
	return out
}
