package pool

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
)

// knowledge_points is also read by paper editing, grading and mistake sync.
// Keep one ordered list so edits through those routes remain visible.
type classificationInput struct {
	PrimaryTopic     *string   `json:"primaryTopic"`
	SecondaryTopics  *[]string `json:"secondaryTopics"`
	Tags             *[]string `json:"tags"`
	Difficulty       *string   `json:"difficulty"`
	AssessmentSource *string   `json:"assessmentSource"`
	VectorReviewed   *bool     `json:"vectorReviewed"`
}

type classificationView struct {
	HasFigureSvg         bool     `json:"hasFigureSvg"`
	PaperIDs             []string `json:"paperIds"`
	TopicIDs             []string `json:"topicIds"`
	PrimaryTopic         string   `json:"primaryTopic"`
	SecondaryTopics      []string `json:"secondaryTopics"`
	Tags                 []string `json:"tags"`
	Difficulty           *string  `json:"difficulty"`
	AssessmentSource     *string  `json:"assessmentSource"`
	PendingVector        bool     `json:"pendingVector"`
	ClassErrorRate       *float64 `json:"classErrorRate"`
	ClassApplicableCount int      `json:"classApplicableCount"`
	AssemblyCount        int      `json:"assemblyCount"`
}

func validClassificationFilter(difficulty, source string) bool {
	switch difficulty {
	case "", "easy", "medium", "hard":
	default:
		return false
	}
	switch source {
	case "", "homework", "exit_ticket", "exam":
		return true
	}
	return false
}

func (c classificationInput) topics(existing []string) ([]string, error) {
	if c.Difficulty != nil && (*c.Difficulty == "" || !validClassificationFilter(*c.Difficulty, "")) {
		return nil, errBad("无效难度")
	}
	if c.AssessmentSource != nil && (*c.AssessmentSource == "" || !validClassificationFilter("", *c.AssessmentSource)) {
		return nil, errBad("无效来源")
	}
	if c.Tags == nil && c.PrimaryTopic == nil && c.SecondaryTopics == nil {
		return existing, nil
	}
	if c.Tags != nil {
		existing = *c.Tags
	}
	var primary string
	var secondary []string
	if len(existing) > 0 {
		primary, secondary = existing[0], existing[1:]
	}
	if c.PrimaryTopic != nil {
		primary = *c.PrimaryTopic
		if c.Tags != nil {
			secondary = existing
		}
	}
	if c.SecondaryTopics != nil {
		secondary = *c.SecondaryTopics
	}
	if primary == "" && len(secondary) == 0 {
		return []string{}, nil
	}
	values := append([]string{primary}, secondary...)
	if len(values) > 100 {
		return nil, errBad("考点过多")
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(values))
	for _, tag := range values {
		tag = strings.TrimSpace(tag)
		if tag == "" || !validSafeText(tag, 200) {
			return nil, errBad("无效考点")
		}
		if !seen[tag] {
			out = append(out, tag)
			seen[tag] = true
		}
	}
	return out, nil
}

func (c classificationInput) save(ctx context.Context, tx pgx.Tx, id, sourceID string, sourceSVG *string) error {
	if id == sourceID && c.Difficulty == nil && c.AssessmentSource == nil && c.VectorReviewed == nil {
		return nil
	}
	// A fork may canonicalize an older SVG while copying it. Carry the review
	// only if the source hash is current and the sanitized output is identical.
	_, err := tx.Exec(ctx, `UPDATE questions q SET difficulty=coalesce($3,src.difficulty),
 assessment_source=coalesce($4,src.assessment_source),
 reviewed_svg_hash=CASE WHEN $5::boolean THEN md5(q.figure_svg)
 WHEN NOT $5::boolean THEN NULL
 WHEN q.figure_svg IS NOT DISTINCT FROM src.figure_svg THEN src.reviewed_svg_hash
 WHEN q.figure_svg=$6 AND src.reviewed_svg_hash=md5(src.figure_svg) THEN md5(q.figure_svg)
 ELSE q.reviewed_svg_hash END
 FROM questions src WHERE q.id=$1 AND src.id=$2`, id, sourceID, c.Difficulty, c.AssessmentSource, c.VectorReviewed, SanitizeSVG(sourceSVG))
	return err
}

const pendingSVG = `(coalesce(figure_svg,'')<>'' AND reviewed_svg_hash IS DISTINCT FROM md5(figure_svg))`

const nonPlaceholderQuestionNoSQL = `btrim(regexp_replace(regexp_replace(btrim(translate(regexp_replace(normalize(coalesce(r.question_no,''), NFKC), '\s+', '', 'g'), '、。．', '...'), '.'), '^第', ''), '题$', ''), '.') !~* '^($|(未识别|未知|不明|无法识别|无题号|未标|待定|待确认|none|null|unknown|n/?a|\?+)(题号?|题)?$|.*(未识别题号|未知题号|无法识别题号|题号不明|无题号))'`

// A linked result keeps its original question even after a paper slot is
// rebound. Only legacy results without a question ID use the owned slot.
// Settled-result filtering aligns with domainpolicy.IsSettledResult and history/attempts.go.
const completedAssessments = `
 FROM question_results r JOIN submissions s ON s.id=r.submission_id
 JOIN batches b ON b.id=s.batch_id
 LEFT JOIN paper_items pi ON pi.id=coalesce(r.paper_item_id,r.paper_question_id) AND pi.owner_id=b.owner_id
 WHERE s.status='done' AND b.owner_id=questions.owner_id AND coalesce(r.question_id,pi.question_id)=questions.id
 AND r.status='ok' AND r.score IS NOT NULL AND r.verdict IN ('correct','wrong','partial','blank')
 AND r.recheck->>'status' IS DISTINCT FROM 'pending' AND r.review_hold IS NULL
 AND ` + nonPlaceholderQuestionNoSQL

func (s *Service) projectQuestions(ctx context.Context, items []PoolQuestionView, classID string) error {
	if len(items) == 0 {
		return nil
	}
	ids := make([]string, len(items))
	for i := range items {
		ids[i] = items[i].ID
	}
	rows, err := s.pool.Query(ctx, `SELECT id,difficulty,assessment_source,`+pendingSVG+`,
 (SELECT count(DISTINCT pi.paper_id) FROM paper_items pi WHERE pi.question_id=questions.id AND pi.owner_id=questions.owner_id),
 stats.n,stats.rate,passive_svg(figure_svg),topic_ids,
 ARRAY(SELECT pi.paper_id FROM paper_items pi JOIN papers p ON p.id=pi.paper_id AND p.owner_id=pi.owner_id
 WHERE pi.question_id=questions.id AND pi.owner_id=questions.owner_id AND p.status='done' ORDER BY pi.created_at,pi.id),
 pool_status,answer_source,stem_latex,analysis_latex,parts,structured_options,option_layout,
 figure_kind,diagram_spec,figure_svg,figure_tikz,figure_image_key,
 reviewed_svg_hash,has_answer_conflict,math_witness_status,is_placeholder_stem
 FROM questions
 LEFT JOIN LATERAL (
 SELECT count(*) n,avg((r.score<r.max_score)::int)::float8 rate`+completedAssessments+`
 AND $2::text<>'' AND b.class_id=$2
 ) stats ON true WHERE id=ANY($1::text[])`, ids, classID)
	if err != nil {
		return err
	}
	defer rows.Close()
	type projectedMeta struct {
		cls       classificationView
		readiness *domainpolicy.QuestionReadiness
	}
	meta := make(map[string]projectedMeta, len(items))
	for rows.Next() {
		var (
			id, pStatus, ansSrc, stem, ana, optLayout, figKind, mwStatus string
			partsRaw, structRaw, diagRaw                                 []byte
			figSvg, figTikz, figKey, revHash                             *string
			hasConflict, isPlaceholder                                   bool
			v                                                            classificationView
		)
		if err := rows.Scan(
			&id, &v.Difficulty, &v.AssessmentSource, &v.PendingVector,
			&v.AssemblyCount, &v.ClassApplicableCount, &v.ClassErrorRate,
			&v.HasFigureSvg, &v.TopicIDs, &v.PaperIDs,
			&pStatus, &ansSrc, &stem, &ana, &partsRaw, &structRaw, &optLayout,
			&figKind, &diagRaw, &figSvg, &figTikz, &figKey,
			&revHash, &hasConflict, &mwStatus, &isPlaceholder,
		); err != nil {
			return err
		}
		figProb := checkQuestionFigureReadiness(
			figKind, stem, optLayout, figKey, figSvg, figTikz,
			hasNonNullJSONBytes(diagRaw), parseStructuredOptionsJSON(structRaw), parsePartsJSON(partsRaw), false,
		)
		r := computePoolQuestionReadiness(domainpolicy.QuestionReadinessInput{
			PoolStatus:            pStatus,
			AnswerSource:          ansSrc,
			StemLatex:             stem,
			AnalysisLatex:         ana,
			PartsJSON:             partsRaw,
			StructuredOptionsJSON: structRaw,
			FigureKind:            figKind,
			FigureSvg:             derefStr(figSvg),
			FigureImageKey:        derefStr(figKey),
			ReviewedSvgHash:       revHash,
			FigureProblem:         figProb,
			HasAnswerConflict:     hasConflict,
			MathWitnessStatus:     mwStatus,
			IsPlaceholderStem:     isPlaceholder,
		})
		meta[id] = projectedMeta{cls: v, readiness: r}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i, item := range items {
		m := meta[item.ID]
		v := m.cls
		v.Tags = item.KnowledgePoints
		v.SecondaryTopics = []string{}
		if len(v.Tags) > 0 {
			v.PrimaryTopic, v.SecondaryTopics = v.Tags[0], v.Tags[1:]
		}
		items[i].classificationView = v
		items[i].Readiness = m.readiness
	}
	return nil
}

func (s *Service) projectOne(ctx context.Context, v *PoolQuestionView, classID string) error {
	items := []PoolQuestionView{*v}
	if err := s.projectQuestions(ctx, items, classID); err != nil {
		return err
	}
	*v = items[0]
	return nil
}
