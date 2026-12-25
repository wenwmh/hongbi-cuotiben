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
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

func ensureAutoDraftPaperTx(
	ctx context.Context, q *sqlcgen.Queries, b sqlcgen.LockBatchByIDRow, lockedPaper *sqlcgen.LockPaperByIDRow,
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
	ds := ParseDraftStandard(b.DraftStandard)
	draftByNorm := make(map[string]DraftStandardQuestion)
	if ds != nil && ds.Status == "ready" {
		for _, dq := range ds.Questions {
			draftByNorm[NormalizeQuestionNo(dq.No)] = dq
		}
	}
	nextOrder := int32(len(existing))
	for _, row := range rows {
		key := NormalizeQuestionNo(row.QuestionNo)
		if existingPQ, exists := pqByNorm[key]; exists {
			dq := draftByNorm[key]
			rawStem := strings.TrimSpace(firstNonEmpty(dq.StemLatex, derefStr(row.WrongExcerptLatex)))
			if !hasAnswerSheetNotice && len([]rune(rawStem)) >= 2 && existingPQ.QuestionID != nil && *existingPQ.QuestionID != "" {
				if poolQ, qerr := q.GetQuestionByID(ctx, *existingPQ.QuestionID); qerr == nil && poolQ.PoolStatus == "incomplete" {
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
					if err := q.UpgradePaperQuestionStem(ctx, sqlcgen.UpgradePaperQuestionStemParams{
						ID: existingPQ.ID, StemLatex: rawStem, NormalizedText: normText,
						Column4: vecLit, EmbeddingSpace: embSpace, UpdatedAt: NextMonotonicTime(existingPQ.UpdatedAt),
					}); err != nil {
						return nil, err
					}
					existingPQ.StemLatex = rawStem
					pqByNorm[key] = existingPQ
				}
			}
			continue
		}
		dq, hasDQ := draftByNorm[key]
		rawStem := strings.TrimSpace(firstNonEmpty(dq.StemLatex, derefStr(row.WrongExcerptLatex)))
		poolStatus := "incomplete"
		if !hasAnswerSheetNotice && len([]rune(rawStem)) >= 2 {
			poolStatus = "candidate"
		}
		stemLatex := rawStem
		if stemLatex == "" {
			if hasAnswerSheetNotice {
				stemLatex = fmt.Sprintf("第 %s 题（纯答题卡占位，待关联正式试卷）", row.QuestionNo)
			} else {
				stemLatex = fmt.Sprintf("第 %s 题（自由直批占位，待补充原题干）", row.QuestionNo)
			}
		}
		kind, maxSc := "written", row.MaxScore
		var rubric []RubricItem
		ansLatex, anaLatex := "", ""
		if hasDQ {
			kind, maxSc, rubric, ansLatex, anaLatex = dq.Kind, dq.MaxScore, dq.Rubric, dq.AnswerLatex, dq.AnalysisLatex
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
			return nil, err
		}
		if err := q.InsertPaperItem(ctx, sqlcgen.InsertPaperItemParams{
			ID: slotID, PaperID: draftPaperID, QuestionID: slotID, OwnerID: b.OwnerID,
			OrderIndex: nextOrder, No: row.QuestionNo, MaxScore: maxSc, CreatedAt: stamp,
		}); err != nil {
			return nil, err
		}
		if err := q.InsertPaperQuestion(ctx, sqlcgen.InsertPaperQuestionParams{
			ID: slotID, PaperID: draftPaperID, OwnerID: b.OwnerID, QuestionID: &slotID,
			OrderIndex: nextOrder, No: row.QuestionNo, Kind: kind, MaxScore: maxSc,
			StemLatex: stemLatex, AnswerLatex: ansLatex, AnalysisLatex: anaLatex, AnswerSource: ansSrc,
			Rubric: rubricBytes, NormalizedText: normText, Column15: vecLit, EmbeddingSpace: embSpace, CreatedAt: stamp,
		}); err != nil {
			return nil, err
		}
		nextOrder++
		pqByNorm[key] = sqlcgen.ListPaperQuestionsByPaperIDRow{
			ID: slotID, PaperID: draftPaperID, OwnerID: b.OwnerID, QuestionID: &slotID,
			No: row.QuestionNo, Kind: kind, MaxScore: maxSc, StemLatex: stemLatex,
			AnswerLatex: ansLatex, AnalysisLatex: anaLatex, FigureMode: "auto",
		}
	}
	return pqByNorm, nil
}

func loadBatchStandards(ctx context.Context, q *sqlcgen.Queries, batch sqlcgen.GetBatchByIDRow, hasFormal bool) ([]StandardItem, error) {
	var pqs []sqlcgen.ListPaperQuestionsByPaperIDRow
	if hasFormal && batch.PaperID != nil {
		var err error
		pqs, err = q.ListPaperQuestionsByPaperID(ctx, *batch.PaperID)
		if err != nil {
			return nil, err
		}
	}
	return buildActiveStandards(hasFormal, pqs, ParseDraftStandard(batch.DraftStandard)), nil
}

func buildActiveStandards(hasFormal bool, pqs []sqlcgen.ListPaperQuestionsByPaperIDRow, ds *DraftStandard) []StandardItem {
	if hasFormal {
		out := make([]StandardItem, 0, len(pqs))
		for _, pq := range pqs {
			var rubric []RubricItem
			_ = json.Unmarshal(pq.Rubric, &rubric)
			var parts []StandardPartItem
			_ = json.Unmarshal(pq.Parts, &parts)
			out = append(out, StandardItem{
				No: pq.No, Kind: pq.Kind, MaxScore: pq.MaxScore, StemLatex: pq.StemLatex,
				AnswerLatex: pq.AnswerLatex, AnalysisLatex: pq.AnalysisLatex, Rubric: rubric, Parts: parts,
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

func shouldAutoLocalEmbed(ctx context.Context, q *sqlcgen.Queries, batchID string) bool {
	b, err := q.GetBatchByID(ctx, batchID)
	if err != nil {
		return false
	}
	u, err := q.GetUserByID(ctx, b.OwnerID)
	if err != nil || u.Disabled {
		return false
	}
	p := parseUserPrefs(u.Prefs)
	switch p.EmbeddingMode {
	case "off", "provider":
		return false
	case "local":
		return true
	default:
		hasExt, err := q.HasExternalEmbeddingProvider(ctx, sqlcgen.HasExternalEmbeddingProviderParams{
			OwnerID: b.OwnerID, Column2: derefStr(p.EmbeddingProviderID),
		})
		return err != nil || !hasExt
	}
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
