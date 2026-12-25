package pool

import (
	"context"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

type errataSyncParams struct {
	Updated              PoolQuestionView
	PreviousDefaultMax   float64
	TextChanged          bool
	NextEmbedLit         string
	NextEmbedSpace       string
	AutoLocalEmbed       bool
	Stamp                time.Time
	LockedPapers         map[string]sqlcgen.LockPaperByIDRow
	RetiredKeys          map[string]struct{}
	DiagramSpecRaw       []byte
	RubricRaw            []byte
	KnowledgePointsRaw   []byte
	OptionsJSONRaw       []byte
	StructuredOptionsRaw []byte
}

func (s *Service) syncPoolQuestionToPapersAndMistakes(
	ctx context.Context, qtx *sqlcgen.Queries, p errataSyncParams,
) error {
	linkedItems, err := qtx.LockPaperItemsByQuestionID(ctx, p.Updated.ID)
	if err != nil {
		return err
	}
	qid := p.Updated.ID
	linkedPQs, err := qtx.LockPaperQuestionsByQuestionID(ctx, &qid)
	if err != nil {
		return err
	}

	itemByID := make(map[string]sqlcgen.PaperItem, len(linkedItems))
	for _, it := range linkedItems {
		itemByID[it.ID] = it
	}
	keptKeys := make(map[string]struct{})
	for _, k := range collectQuestionFigureKeys(p.Updated.FigureImageKey, p.Updated.StructuredOptions, p.Updated.Parts) {
		keptKeys[k] = struct{}{}
	}

	affectedPapers := make(map[string]struct{})
	linkedPQIDs := make([]string, 0, len(linkedPQs))
	for _, pq := range linkedPQs {
		linkedPQIDs = append(linkedPQIDs, pq.ID)
		affectedPapers[pq.PaperID] = struct{}{}

		slot, hasSlot := itemByID[pq.ID]
		effMax := pq.MaxScore
		var effOverride map[string]float64
		var rubricRaw = p.RubricRaw

		if hasSlot {
			slotOverride := parsePartScoresOverrideJSON(slot.PartScoresOverride)
			reMax, reOverride, changed := ReconcileSlotAfterErrata(
				p.Updated.Parts, p.Updated.DefaultMaxScore, p.PreviousDefaultMax, slot.MaxScore, slotOverride,
			)
			effMax = reMax
			effOverride = reOverride
			if changed {
				if err := qtx.UpdatePaperItemScores(ctx, sqlcgen.UpdatePaperItemScoresParams{
					ID:                 slot.ID,
					MaxScore:           reMax,
					PartScoresOverride: marshalOptionalJSON(reOverride),
					UpdatedAt:          nextUpdatedAt(s.nowFn, slot.UpdatedAt, p.Stamp),
				}); err != nil {
					return err
				}
			}
			if len(slot.RubricOverride) > 0 && string(slot.RubricOverride) != "null" {
				rubricRaw = slot.RubricOverride
			}
		}

		for _, prevKey := range collectQuestionFigureKeys(pq.FigureImageKey, parseStructuredOptionsJSON(pq.StructuredOptions), parsePartsJSON(pq.Parts)) {
			if _, keep := keptKeys[prevKey]; !keep {
				p.RetiredKeys[prevKey] = struct{}{}
			}
		}

		effParts := applyPartScoresOverride(p.Updated.Parts, effOverride)
		effPartsRaw := marshalJSONArray(effParts)
		pqUpdatedAt := nextUpdatedAt(s.nowFn, pq.UpdatedAt, p.Stamp)

		if !p.TextChanged {
			if err := qtx.UpdatePaperQuestionSyncPreserveEmbed(ctx, sqlcgen.UpdatePaperQuestionSyncPreserveEmbedParams{
				ID: pq.ID, Kind: p.Updated.Kind, MaxScore: effMax, StemLatex: p.Updated.StemLatex,
				OptionsJson: p.OptionsJSONRaw, StructuredOptions: p.StructuredOptionsRaw,
				OptionLayout: p.Updated.OptionLayout, Parts: effPartsRaw,
				AnswerLatex: p.Updated.AnswerLatex, AnalysisLatex: p.Updated.AnalysisLatex,
				AnswerSource: p.Updated.AnswerSource, FigureKind: p.Updated.FigureKind,
				DiagramSpec: p.DiagramSpecRaw, FigureSvg: p.Updated.FigureSvg, FigureTikz: p.Updated.FigureTikz,
				FigureCaption: p.Updated.FigureCaption, FigureImageKey: p.Updated.FigureImageKey,
				FigureMode: p.Updated.FigureMode, KnowledgePoints: p.KnowledgePointsRaw,
				Rubric: rubricRaw, NormalizedText: p.Updated.NormalizedText, UpdatedAt: pqUpdatedAt,
			}); err != nil {
				return err
			}
		} else {
			if err := qtx.UpdatePaperQuestionSyncWithEmbed(ctx, sqlcgen.UpdatePaperQuestionSyncWithEmbedParams{
				ID: pq.ID, QuestionID: &qid, Kind: p.Updated.Kind, MaxScore: effMax, StemLatex: p.Updated.StemLatex,
				OptionsJson: p.OptionsJSONRaw, StructuredOptions: p.StructuredOptionsRaw,
				OptionLayout: p.Updated.OptionLayout, Parts: effPartsRaw,
				AnswerLatex: p.Updated.AnswerLatex, AnalysisLatex: p.Updated.AnalysisLatex,
				AnswerSource: p.Updated.AnswerSource, FigureKind: p.Updated.FigureKind,
				DiagramSpec: p.DiagramSpecRaw, FigureSvg: p.Updated.FigureSvg, FigureTikz: p.Updated.FigureTikz,
				FigureCaption: p.Updated.FigureCaption, FigureImageKey: p.Updated.FigureImageKey,
				FigureMode: p.Updated.FigureMode, KnowledgePoints: p.KnowledgePointsRaw,
				Rubric: rubricRaw, NormalizedText: p.Updated.NormalizedText,
				Column23: p.NextEmbedLit, EmbeddingSpace: p.NextEmbedSpace, UpdatedAt: pqUpdatedAt,
			}); err != nil {
				return err
			}
		}
	}

	// Re-render full_latex and write monotonic updatedAt to every affected paper in COLLATE "C" order.
	paperIDs := make([]string, 0, len(affectedPapers))
	for pid := range affectedPapers {
		paperIDs = append(paperIDs, pid)
	}
	for _, pid := range sortedUnique(paperIDs) {
		paperRow, ok := p.LockedPapers[pid]
		if !ok {
			continue
		}
		paperQs, err := qtx.ListPaperQuestionsForLatex(ctx, pid)
		if err != nil {
			return err
		}
		if err := qtx.UpdatePaperFullLatex(ctx, sqlcgen.UpdatePaperFullLatexParams{
			ID:        pid,
			FullLatex: renderPaperFullLatex(paperRow.Title, paperQs),
			UpdatedAt: nextUpdatedAt(s.nowFn, paperRow.UpdatedAt, p.Stamp),
		}); err != nil {
			return err
		}
	}

	// Sync linked non-divergent mistakes in COLLATE "C" order, guarding student showAnswers.
	if err := s.syncLinkedMistakesTx(ctx, qtx, p, linkedPQIDs); err != nil {
		return err
	}

	// Prune stale spatial_regions whose crop key no longer matches.
	targets := append([]string{p.Updated.ID}, linkedPQIDs...)
	return pruneStaleSpatialRegionsTx(ctx, qtx, targets, "", p.Updated.FigureImageKey, p.Updated.StructuredOptions, p.Updated.Parts)
}

func (s *Service) syncLinkedMistakesTx(
	ctx context.Context, qtx *sqlcgen.Queries, p errataSyncParams, linkedPQIDs []string,
) error {
	rows, err := qtx.LockLinkedMistakesForSync(ctx, sqlcgen.LockLinkedMistakesForSyncParams{
		Column1: p.Updated.ID,
		Column2: linkedPQIDs,
	})
	if err != nil {
		return err
	}
	linkedSlotSet := make(map[string]struct{}, len(linkedPQIDs))
	for _, id := range linkedPQIDs {
		linkedSlotSet[id] = struct{}{}
	}
	qid := p.Updated.ID

	for _, m := range rows {
		// Historical conflict guard matching apps/api/src/linked-mistakes.ts.
		histID := derefStr(m.ResultQuestionID)
		if histID == "" {
			histID = derefStr(m.QuestionID)
		}
		if histID != "" {
			if histID != qid {
				continue
			}
		} else if pqID := derefStr(m.PaperQuestionID); pqID == "" {
			continue
		} else if _, ok := linkedSlotSet[pqID]; !ok {
			continue
		}

		if m.FigureImageKey != nil && *m.FigureImageKey != "" && derefStr(p.Updated.FigureImageKey) != *m.FigureImageKey {
			p.RetiredKeys[*m.FigureImageKey] = struct{}{}
		}

		nextAnalysis := ""
		if m.OwnerID == p.Updated.OwnerID {
			nextAnalysis = p.Updated.AnalysisLatex
		} else if m.BatchPublished != nil && *m.BatchPublished && m.BatchShowAnswers != nil && *m.BatchShowAnswers {
			nextAnalysis = p.Updated.AnalysisLatex
		}

		mUpdatedAt := nextUpdatedAt(s.nowFn, m.UpdatedAt, p.Stamp)
		if m.NormalizedText == p.Updated.NormalizedText {
			if err := qtx.UpdateMistakeSyncPreserveEmbed(ctx, sqlcgen.UpdateMistakeSyncPreserveEmbedParams{
				ID: m.ID, QuestionID: &qid, StemLatex: p.Updated.StemLatex, AnalysisLatex: nextAnalysis,
				FigureSvg: p.Updated.FigureSvg, FigureImageKey: p.Updated.FigureImageKey,
				FigureMode: p.Updated.FigureMode, NormalizedText: p.Updated.NormalizedText, UpdatedAt: mUpdatedAt,
			}); err != nil {
				return err
			}
			continue
		}

		embLit, embSpace := "", ""
		if m.OwnerID == p.Updated.OwnerID && p.AutoLocalEmbed {
			seed := p.Updated.NormalizedText
			if seed == "" {
				seed = p.Updated.StemLatex
			}
			embLit = FormatVectorLiteral(LocalTextEmbedding1536(seed))
			embSpace = LocalEmbeddingSpace
		}
		if err := qtx.UpdateMistakeSyncWithEmbed(ctx, sqlcgen.UpdateMistakeSyncWithEmbedParams{
			ID: m.ID, QuestionID: &qid, StemLatex: p.Updated.StemLatex, AnalysisLatex: nextAnalysis,
			FigureSvg: p.Updated.FigureSvg, FigureImageKey: p.Updated.FigureImageKey,
			FigureMode: p.Updated.FigureMode, NormalizedText: p.Updated.NormalizedText,
			Column9: embLit, EmbeddingSpace: embSpace, UpdatedAt: mUpdatedAt,
		}); err != nil {
			return err
		}
	}
	return nil
}

func pruneStaleSpatialRegionsTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	targetIDs []string,
	paperID string,
	figImageKey *string,
	opts []StructuredOption,
	parts []QuestionPart,
) error {
	unique := sortedUnique(targetIDs)
	if len(unique) == 0 {
		return nil
	}
	type srRow struct {
		id, targetType, subKey string
		cropKey                *string
	}
	var regions []srRow
	if paperID != "" {
		rows, err := qtx.ListSpatialRegionsByTargetIDsAndPaper(ctx, sqlcgen.ListSpatialRegionsByTargetIDsAndPaperParams{
			Column1: unique,
			OwnerID: paperID,
		})
		if err != nil {
			return err
		}
		for _, r := range rows {
			regions = append(regions, srRow{r.ID, r.TargetType, r.SubKey, r.CropImageKey})
		}
	} else {
		rows, err := qtx.ListSpatialRegionsByTargetIDs(ctx, unique)
		if err != nil {
			return err
		}
		for _, r := range rows {
			regions = append(regions, srRow{r.ID, r.TargetType, r.SubKey, r.CropImageKey})
		}
	}
	if len(regions) == 0 {
		return nil
	}

	optByKey := make(map[string]string, len(opts))
	for _, o := range opts {
		optByKey[strings.ToUpper(strings.TrimSpace(o.Key))] = derefStr(o.FigureImageKey)
	}
	type partInfo struct {
		figKey string
		opts   map[string]string
	}
	partByID := make(map[string]partInfo, len(parts))
	for _, pt := range parts {
		po := make(map[string]string, len(pt.StructuredOptions))
		for _, o := range pt.StructuredOptions {
			po[strings.ToUpper(strings.TrimSpace(o.Key))] = derefStr(o.FigureImageKey)
		}
		partByID[pt.ID] = partInfo{figKey: derefStr(pt.FigureImageKey), opts: po}
	}

	matches := func(currentKey string, cropKey *string) bool {
		if currentKey == "" {
			return false
		}
		if cropKey != nil && *cropKey != "" && *cropKey != currentKey {
			return false
		}
		return true
	}

	var stale []string
	for _, reg := range regions {
		switch reg.targetType {
		case "question_stem_figure":
			if !matches(derefStr(figImageKey), reg.cropKey) {
				stale = append(stale, reg.id)
			}
		case "option_figure":
			cur := optByKey[strings.ToUpper(strings.TrimSpace(reg.subKey))]
			if !matches(cur, reg.cropKey) {
				stale = append(stale, reg.id)
			}
		case "part_figure":
			pi, ok := partByID[strings.TrimSpace(reg.subKey)]
			if !ok || !matches(pi.figKey, reg.cropKey) {
				stale = append(stale, reg.id)
			}
		case "part_option_figure":
			pid, optKey, found := strings.Cut(reg.subKey, ":")
			pi, ok := partByID[strings.TrimSpace(pid)]
			if !found || !ok || !matches(pi.opts[strings.ToUpper(strings.TrimSpace(optKey))], reg.cropKey) {
				stale = append(stale, reg.id)
			}
		}
	}
	if len(stale) == 0 {
		return nil
	}
	return qtx.DeleteSpatialRegionsByIDs(ctx, sortedUnique(stale))
}
