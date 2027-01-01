package grader

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

func draftPlaceholder(no string) string {
	return fmt.Sprintf("第 %s 题（自由直批占位，待补充原题干）", no)
}

func ensureAutoDraftPaperTx(
	ctx context.Context, q *sqlcgen.Queries, b sqlcgen.Batch, lockedPaper *sqlcgen.Paper,
	rows []GradedQuestion, hasAnswerSheetNotice, autoLocalEmbed bool,
) (map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, error) {
	stamp := NextMonotonicTime()
	draftPaperID := derefStr(b.PaperID)
	if draftPaperID == "" {
		draftPaperID = uuid.NewString()
		prog := "自由直批自动草稿卷"
		if hasAnswerSheetNotice {
			prog = "纯答题卡自动草稿卷（待关联正式试卷）"
		}
		if err := q.InsertDraftPaper(ctx, sqlcgen.InsertDraftPaperParams{
			ID: draftPaperID, OwnerID: b.OwnerID, Title: b.Title + " · 草稿卷", ProgressText: prog, CreatedAt: stamp,
		}); err != nil {
			return nil, err
		}
		if err := q.UpdateBatchPaperID(ctx, sqlcgen.UpdateBatchPaperIDParams{ID: b.ID, PaperID: &draftPaperID}); err != nil {
			return nil, err
		}
	}
	existing, err := q.ListPaperQuestionsByPaperID(ctx, draftPaperID)
	if err != nil {
		return nil, err
	}
	pqByNorm := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, len(existing))
	for _, pq := range existing {
		pqByNorm[NormalizeQuestionNo(pq.No)] = pq
	}
	ds := activeDraftStandardForBatch(b)
	draftByNorm := make(map[string]DraftStandardQuestion)
	var draftOrder []DraftStandardQuestion
	if ds != nil {
		for _, dq := range ds.Questions {
			if IsPlaceholderQuestionNo(dq.No) {
				continue
			}
			draftByNorm[NormalizeQuestionNo(dq.No)] = dq
			draftOrder = append(draftOrder, dq)
		}
		sort.Slice(draftOrder, func(i, j int) bool { return CompareQuestionNos(draftOrder[i].No, draftOrder[j].No) < 0 })
	}
	nextOrder := int32(len(existing))
	insertDraftSlot := func(no, kind string, maxSc float64, rawStem, ansLatex, anaLatex string, rubric []RubricItem) error {
		key := NormalizeQuestionNo(no)
		hasStem := !hasAnswerSheetNotice && len([]rune(rawStem)) >= 2 &&
			!strings.Contains(rawStem, "自由直批占位") && !strings.Contains(rawStem, "纯答题卡占位")
		poolStatus := "candidate"
		if !hasStem {
			poolStatus = "incomplete"
		}
		stemLatex := rawStem
		if stemLatex == "" {
			if hasAnswerSheetNotice {
				stemLatex = fmt.Sprintf("第 %s 题（纯答题卡占位，待关联正式试卷）", no)
			} else {
				stemLatex = draftPlaceholder(no)
			}
		}
		if kind == "" {
			kind = "written"
		}
		if rubric == nil {
			rubric = []RubricItem{}
		}
		ansSrc := "none"
		if ansLatex != "" || anaLatex != "" {
			ansSrc = "ai_generated"
		}
		normText := agent.NormalizeLatexForSearch(stemLatex, nil)
		fp := figures.ComputeQuestionFingerprint(kind, stemLatex, nil, nil, nil)
		vecLit, embSpace := "", ""
		if autoLocalEmbed {
			vecLit = pgvector.NewVector(agent.LocalTextEmbedding1536(firstNonEmpty(normText, stemLatex))).String()
			embSpace = agent.LocalEmbeddingSpace
		}
		slotID := uuid.NewString()
		rubricBytes := mustMarshalNoEscape(rubric)
		if err := q.InsertPoolQuestion(ctx, sqlcgen.InsertPoolQuestionParams{
			ID: slotID, OwnerID: b.OwnerID, PoolStatus: poolStatus, Kind: kind, DefaultMaxScore: maxSc,
			StemLatex: stemLatex, AnswerLatex: ansLatex, AnalysisLatex: anaLatex, AnswerSource: ansSrc,
			Rubric: rubricBytes, ContentFingerprint: fp, NormalizedText: normText, Column13: vecLit,
			EmbeddingSpace: embSpace, CreatedAt: stamp,
		}); err != nil {
			return err
		}
		if err := q.InsertPaperItem(ctx, sqlcgen.InsertPaperItemParams{
			ID: slotID, PaperID: draftPaperID, QuestionID: slotID, OwnerID: b.OwnerID,
			OrderIndex: nextOrder, No: no, MaxScore: maxSc, CreatedAt: stamp,
		}); err != nil {
			return err
		}
		nextOrder++
		pqByNorm[key] = sqlcgen.ListPaperQuestionsByPaperIDRow{
			ID: slotID, PaperID: draftPaperID, OwnerID: b.OwnerID, QuestionID: slotID,
			No: no, Kind: kind, MaxScore: maxSc, StemLatex: stemLatex,
			AnswerLatex: ansLatex, AnalysisLatex: anaLatex, AnswerSource: ansSrc, FigureMode: "auto",
		}
		return nil
	}

	// Pre-seed canonical DraftStandard slots first so every submission binds to one unfractured paper schema.
	for _, dq := range draftOrder {
		key := NormalizeQuestionNo(dq.No)
		if _, exists := pqByNorm[key]; exists {
			continue
		}
		if err := insertDraftSlot(dq.No, dq.Kind, dq.MaxScore, strings.TrimSpace(dq.StemLatex), dq.AnswerLatex, dq.AnalysisLatex, dq.Rubric); err != nil {
			return nil, err
		}
	}

	for _, row := range rows {
		if IsPlaceholderQuestionNo(row.QuestionNo) {
			continue
		}
		key := NormalizeQuestionNo(row.QuestionNo)
		dq, hasDQ := draftByNorm[key]
		rawStem := strings.TrimSpace(firstNonEmpty(dq.StemLatex, derefStr(row.WrongExcerptLatex)))
		hasStem := !hasAnswerSheetNotice && len([]rune(rawStem)) >= 2 &&
			!strings.Contains(rawStem, "自由直批占位") && !strings.Contains(rawStem, "纯答题卡占位")
		if existingPQ, exists := pqByNorm[key]; exists {
			if hasStem && existingPQ.QuestionID != "" {
				poolQ, err := q.GetQuestionByID(ctx, existingPQ.QuestionID)
				if db.IsNotFound(err) {
					continue
				}
				if err != nil {
					return nil, err
				}
				placeholder := poolQ.PoolStatus == "candidate" && poolQ.StemLatex == draftPlaceholder(existingPQ.No)
				if poolQ.PoolStatus == "incomplete" || placeholder {
					normText := agent.NormalizeLatexForSearch(rawStem, nil)
					fp := figures.ComputeQuestionFingerprint(poolQ.Kind, rawStem, nil, nil, nil)
					vecLit, embSpace := "", ""
					if autoLocalEmbed {
						vecLit = pgvector.NewVector(agent.LocalTextEmbedding1536(firstNonEmpty(normText, rawStem))).String()
						embSpace = agent.LocalEmbeddingSpace
					}
					if err := q.UpgradeIncompletePoolQuestion(ctx, sqlcgen.UpgradeIncompletePoolQuestionParams{
						ID: poolQ.ID, StemLatex: rawStem, ContentFingerprint: fp, NormalizedText: normText,
						Column5: vecLit, EmbeddingSpace: embSpace, UpdatedAt: NextMonotonicTime(poolQ.UpdatedAt),
					}); err != nil {
						return nil, err
					}
					if err := q.TouchPaperItemUpdatedAt(ctx, sqlcgen.TouchPaperItemUpdatedAtParams{
						ID: existingPQ.ID, UpdatedAt: NextMonotonicTime(existingPQ.UpdatedAt),
					}); err != nil {
						return nil, err
					}
					existingPQ.StemLatex = rawStem
					pqByNorm[key] = existingPQ
				}
			}
			continue
		}
		kind, maxSc := "written", row.MaxScore
		var rubric []RubricItem
		ansLatex, anaLatex := "", ""
		if hasDQ {
			kind, maxSc, rubric, ansLatex, anaLatex = dq.Kind, dq.MaxScore, dq.Rubric, dq.AnswerLatex, dq.AnalysisLatex
		}
		if err := insertDraftSlot(row.QuestionNo, kind, maxSc, rawStem, ansLatex, anaLatex, rubric); err != nil {
			return nil, err
		}
	}
	return pqByNorm, nil
}

// isUneditedAutoAnchoredDraft reports whether ds is an AI auto-anchored DraftStandard
// that has never been manually edited/confirmed by a teacher via PATCH /draft-standard.
func isUneditedAutoAnchoredDraft(ds *DraftStandard) bool {
	if ds == nil {
		return false
	}
	if ds.SourceSubmissionID == nil || strings.TrimSpace(*ds.SourceSubmissionID) == "" {
		return false
	}
	if ds.GeneratedAt == nil || strings.TrimSpace(*ds.GeneratedAt) == "" {
		return true
	}
	return strings.TrimSpace(ds.UpdatedAt) == strings.TrimSpace(*ds.GeneratedAt)
}

func activeDraftStandardForBatch(b sqlcgen.Batch) *DraftStandard {
	ds := ParseDraftStandard(b.DraftStandard)
	if ds == nil || ds.Status != "ready" || len(ds.Questions) == 0 {
		return nil
	}
	if !b.SolveBeforeGrade && isUneditedAutoAnchoredDraft(ds) {
		return nil
	}
	return ds
}

func loadBatchStandards(ctx context.Context, q *sqlcgen.Queries, batch sqlcgen.Batch, hasFormal bool) ([]StandardItem, error) {
	var pqs []sqlcgen.ListPaperQuestionsByPaperIDRow
	if hasFormal && batch.PaperID != nil {
		var err error
		pqs, err = q.ListPaperQuestionsByPaperID(ctx, *batch.PaperID)
		if err != nil {
			return nil, err
		}
	}
	return buildActiveStandards(hasFormal, pqs, activeDraftStandardForBatch(batch)), nil
}

func buildActiveStandards(hasFormal bool, pqs []sqlcgen.ListPaperQuestionsByPaperIDRow, ds *DraftStandard) []StandardItem {
	if hasFormal {
		out := make([]StandardItem, 0, len(pqs))
		for _, pq := range pqs {
			var rubric []RubricItem
			_ = json.Unmarshal(pq.Rubric, &rubric)
			var parts []StandardPartItem
			_ = json.Unmarshal(pq.Parts, &parts)
			ansSrc := firstNonEmpty(pq.AnswerSource, "official")
			out = append(out, StandardItem{
				PaperItemID: pq.ID, No: pq.No, Kind: pq.Kind, MaxScore: pq.MaxScore, StemLatex: pq.StemLatex,
				AnswerLatex: pq.AnswerLatex, AnalysisLatex: pq.AnalysisLatex, Rubric: rubric, Parts: parts,
				AnswerSource:       ansSrc,
				UnverifiedGeometry: ansSrc == "ai_generated" && strings.Contains(pq.AnalysisLatex, UnverifiedGeometryAnchorTag),
			})
		}
		return out
	}
	if ds != nil && ds.Status == "ready" && len(ds.Questions) > 0 {
		out := make([]StandardItem, 0, len(ds.Questions))
		for _, dq := range ds.Questions {
			out = append(out, StandardItem{
				No: dq.No, Kind: dq.Kind, MaxScore: dq.MaxScore, StemLatex: dq.StemLatex,
				AnswerLatex: dq.AnswerLatex, AnalysisLatex: dq.AnalysisLatex, Rubric: dq.Rubric,
				AnswerSource:       "ai_generated",
				HasConflict:        strings.Contains(dq.AnalysisLatex, "[多窗口定锚答案冲突待核]"),
				UnverifiedGeometry: strings.Contains(dq.AnalysisLatex, UnverifiedGeometryAnchorTag),
			})
		}
		return out
	}
	return nil
}

func standardSignature(paperID *string, std *StandardItem) string {
	return string(mustMarshalNoEscape([]any{derefStr(paperID), std}))
}

func standardsListSignature(paperID *string, stds []StandardItem) string {
	sigs := make([]string, len(stds))
	for i := range stds {
		sigs[i] = standardSignature(paperID, &stds[i])
	}
	sort.Strings(sigs)
	return string(mustMarshalNoEscape(sigs))
}

func attachRecheckMetas(base *AIMeta, rcMetas []*AIMeta, subID, key string) *AIMeta {
	acc := base
	for _, m := range rcMetas {
		if m == nil {
			continue
		}
		cp := *m
		if cp.CallID == "" {
			cp.CallID = fmt.Sprintf("recheck-%s-%s-%d-%d-%d", subID, key, cp.DurationMs, cp.InputTokens, cp.OutputTokens)
		}
		acc = MergeAIMetaCalls(acc, &cp)
	}
	return acc
}

func renderBatchReferences(ctx context.Context, deps *WorkerDeps, refFilesJSON []byte, highRes bool) []agent.PageImage {
	var files []figures.SourceFile
	if len(refFilesJSON) == 0 || json.Unmarshal(refFilesJSON, &files) != nil || len(files) == 0 || deps.PyTools == nil {
		return nil
	}
	rendered, written, err := RenderSourcesToSubmissionStore(ctx, deps.PyTools, deps.Store, deps.WorkDir, "ref-"+uuid.NewString(), refFilesJSON, deps.Logger)
	for _, k := range written {
		_ = deps.Store.Delete(context.Background(), k)
	}
	if err != nil {
		return nil
	}
	out := make([]agent.PageImage, 0, len(rendered))
	useFull := highRes
	fullBytes := 0
	for _, rp := range rendered {
		if useFull {
			fullBytes += len(rp.Base64Full)
			if len(out)+1 > ReferenceFullMaxPages || fullBytes > ReferenceFullMaxBytes {
				useFull = false
			}
		}
		data := rp.Base64Preview
		if useFull && rp.Base64Full != "" {
			data = rp.Base64Full
		}
		out = append(out, agent.PageImage{Page: int(rp.PageIndex), Data: data, MimeType: "image/jpeg"})
	}
	return out
}

func shouldAutoLocalEmbed(ctx context.Context, deps *WorkerDeps, batchID string) bool {
	b, err := sqlcgen.New(deps.Pool).GetBatchByID(ctx, batchID)
	if err != nil {
		return false
	}
	policy, err := agent.ResolveModelPolicy(ctx, deps.Pool, deps.Box, b.OwnerID)
	return err == nil && policy.Space == agent.LocalEmbeddingSpace
}

func uniqueStrings(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func nonNilInts(in []int) []int {
	if in == nil {
		return []int{}
	}
	return in
}
func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}
func nonNilStepScores(in []StepScoreItem) []StepScoreItem {
	if in == nil {
		return []StepScoreItem{}
	}
	return in
}
func nonNilRegions(in []AnswerRegion) []AnswerRegion {
	if in == nil {
		return []AnswerRegion{}
	}
	return in
}
func nonNilParts(in []GradedPartResult) []GradedPartResult {
	if in == nil {
		return []GradedPartResult{}
	}
	return in
}
