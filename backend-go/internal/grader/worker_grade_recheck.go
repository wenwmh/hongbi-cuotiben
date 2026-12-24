package grader

import (
	"context"
	"encoding/base64"
	"fmt"
	"sync"
	"sync/atomic"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

type recheckEntry struct {
	Recheck *QuestionRecheck
	StdSig  string
}

func (w *GradeSubmissionWorker) runAdversarialRechecks(
	ctx context.Context,
	batch sqlcgen.GetBatchByIDRow,
	sub sqlcgen.UpdateSubmissionStateRow,
	preRows []GradedQuestion,
	standards []StandardItem,
	startedWithFormal bool,
	promptBody string,
	refImages []agent.PageImage,
	tools []agent.ToolDef,
	execTool agent.ToolExecutor,
	procToken string,
) (map[string]recheckEntry, map[string][]*AIMeta) {
	byNorm := make(map[string]recheckEntry)
	metasByNorm := make(map[string][]*AIMeta)
	if batch.RecheckMode != "smart" || len(preRows) == 0 {
		return byNorm, metasByNorm
	}
	stdMap := make(map[string]*StandardItem, len(standards))
	for i := range standards {
		stdMap[NormalizeQuestionNo(standards[i].No)] = &standards[i]
	}
	var eligible []GradedQuestion
	for _, r := range preRows {
		if !r.HasIncompletePages && !IsUnlocatedMissedResult(r.AIMeta, false, r.AnchorY, r.Score, r.Verdict, r.Pages, r.Comment) {
			eligible = append(eligible, r)
		}
	}
	targets := SelectRecheckCandidates(eligible, stdMap, MaxRecheckPerSubmission)
	if len(targets) == 0 {
		return byNorm, metasByNorm
	}
	q := sqlcgen.New(w.Deps.Pool)
	rcCfg, err := ResolveModelConfig(ctx, q, w.Deps.Box, batch.OwnerID, derefStr(batch.ProviderID), "recheck", true)
	if err != nil {
		return byNorm, metasByNorm
	}
	rcAsk := w.Deps.RecheckAskOverride
	if rcAsk == nil {
		rcAsk = w.Deps.AskOverride
	}
	var mu sync.Mutex
	var cursor, completed atomic.Int32
	workers := min(2, len(targets))
	var wg sync.WaitGroup
	for wi := 0; wi < workers; wi++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				idx := int(cursor.Add(1) - 1)
				if idx >= len(targets) {
					return
				}
				row := targets[idx].Row
				done := int(completed.Load()) + 1
				_, _ = w.updateSubmissionState(ctx, sub.ID, procToken, "grading",
					fmt.Sprintf("正在独立挑刺复核第 %s 题（%d/%d）", row.QuestionNo, done, len(targets)),
					nil, sub.PageCount, sub.RenderedPageSetID)
				k := NormalizeQuestionNo(row.QuestionNo)
				std := stdMap[k]
				var paperIDForSig *string
				if startedWithFormal {
					paperIDForSig = batch.PaperID
				}
				sig := standardSignature(paperIDForSig, std)
				qPages := loadRecheckPages(ctx, w.Deps, sub, row, batch.HighRes)
				if len(qPages) > 0 {
					rc, rcErr := RecheckSingleQuestion(ctx, RecheckQuestionInput{
						Engine: w.Deps.Engine, Ask: rcAsk, Config: *rcCfg, ModelName: rcCfg.Model,
						Pages: qPages, References: refImages, QuestionNo: row.QuestionNo,
						ExpectedMaxScore: row.MaxScore, Standard: std,
						Primary: RecheckPrimarySummary{
							QuestionNo: row.QuestionNo, Verdict: row.Verdict, Score: row.Score,
							MaxScore: row.MaxScore, Status: row.Status, StudentAnswerLatex: row.StudentAnswerLatex,
							StudentSteps: row.StudentSteps, StepScores: row.StepScores, ErrorTag: row.ErrorTag, Comment: row.Comment,
						},
						TemplateBody: promptBody, Instructions: batch.Instructions, ReferenceText: batch.ReferenceText,
						Tools: tools, ExecuteTool: execTool,
						OnMeta: func(m *AIMeta) {
							if m != nil {
								mu.Lock()
								metasByNorm[k] = append(metasByNorm[k], m)
								mu.Unlock()
							}
						},
					})
					if rcErr == nil && rc != nil {
						mu.Lock()
						byNorm[k] = recheckEntry{Recheck: rc, StdSig: sig}
						mu.Unlock()
					}
				}
				completed.Add(1)
			}
		}()
	}
	wg.Wait()
	return byNorm, metasByNorm
}

func loadRecheckPages(ctx context.Context, deps *WorkerDeps, sub sqlcgen.UpdateSubmissionStateRow, row GradedQuestion, highRes bool) []agent.PageImage {
	rawPages := row.Pages
	if len(rawPages) == 0 {
		rawPages = []int{row.Page}
	}
	var valid []int
	for _, n := range rawPages {
		if n >= 1 && n <= int(sub.PageCount) {
			valid = append(valid, n)
		}
	}
	if len(valid) == 0 {
		valid = []int{1}
	}
	valid = sortIntsUniq(valid)
	windowBytes := 0
	downgraded := !highRes
	var out []agent.PageImage
	for _, n := range valid {
		var buf []byte
		if !downgraded {
			if full, err := ReadSubmissionPageBytes(ctx, deps.Store, sub.ID, sub.RenderedPageSetID, n, "full"); err == nil && windowBytes+len(full) <= RegradeWindowFullBudget {
				buf = full
			} else {
				downgraded = true
			}
		}
		if len(buf) == 0 {
			prev, err := ReadSubmissionPageBytes(ctx, deps.Store, sub.ID, sub.RenderedPageSetID, n, "preview")
			if err != nil {
				return nil
			}
			buf = prev
		}
		if windowBytes+len(buf) > RegradeWindowHardMaxBytes {
			return nil
		}
		windowBytes += len(buf)
		out = append(out, agent.PageImage{Page: n, Data: base64.StdEncoding.EncodeToString(buf), MimeType: "image/jpeg"})
	}
	if len(out) != len(valid) {
		return nil
	}
	return out
}
