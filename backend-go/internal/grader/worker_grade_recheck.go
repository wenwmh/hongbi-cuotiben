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
	batch sqlcgen.Batch,
	sub sqlcgen.UpdateSubmissionStateRow,
	preRows []GradedQuestion,
	standards []StandardItem,
	startedWithFormal bool,
	promptBody string,
	refImages []agent.PageImage,
	tools []agent.ToolDef,
	execTool agent.ToolExecutor,
	procToken string,
) (map[string]recheckEntry, map[string][]*AIMeta, map[string]RecheckAuditRecord) {
	byNorm := make(map[string]recheckEntry)
	metasByNorm := make(map[string][]*AIMeta)
	auditByNorm := make(map[string]RecheckAuditRecord, len(preRows))
	if batch.RecheckMode != "smart" || len(preRows) == 0 {
		for _, r := range preRows {
			auditByNorm[NormalizeQuestionNo(r.QuestionNo)] = RecheckAuditRecord{
				Status: RecheckAuditNotRequested, Reason: "recheck_mode_off",
			}
		}
		return byNorm, metasByNorm, auditByNorm
	}
	stdMap := make(map[string]*StandardItem, len(standards))
	for i := range standards {
		stdMap[NormalizeQuestionNo(standards[i].No)] = &standards[i]
	}
	var eligible []GradedQuestion
	for _, r := range preRows {
		k := NormalizeQuestionNo(r.QuestionNo)
		if r.HasIncompletePages {
			auditByNorm[k] = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "incomplete_pages"}
			continue
		}
		if IsUnlocatedMissedResult(r.AIMeta, false, r.AnchorY, r.Score, r.Verdict, r.Pages, r.Comment) {
			auditByNorm[k] = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "unlocated_missed"}
			continue
		}
		if !ShouldAdversarialRecheck(r, stdMap[k]) {
			auditByNorm[k] = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "low_risk_not_selected"}
			continue
		}
		eligible = append(eligible, r)
	}
	targets := SelectRecheckCandidates(eligible, stdMap, MaxRecheckPerSubmission)
	selectedSet := make(map[string]bool, len(targets))
	for _, t := range targets {
		selectedSet[NormalizeQuestionNo(t.Row.QuestionNo)] = true
	}
	for _, r := range eligible {
		k := NormalizeQuestionNo(r.QuestionNo)
		if !selectedSet[k] {
			auditByNorm[k] = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "budget_exceeded"}
		}
	}
	if len(targets) == 0 {
		return byNorm, metasByNorm, auditByNorm
	}
	q := sqlcgen.New(w.Deps.Pool)
	rcCfg, err := ResolveModelConfig(ctx, q, w.Deps.Box, batch.OwnerID, derefStr(batch.ProviderID), "recheck", true)
	if err != nil {
		reason := SanitizeRecheckErrorReason(err)
		status := RecheckAuditFailed
		if reason == "provider_unavailable" {
			status = RecheckAuditSkipped
		}
		for _, t := range targets {
			auditByNorm[NormalizeQuestionNo(t.Row.QuestionNo)] = RecheckAuditRecord{Status: status, Reason: reason}
		}
		return byNorm, metasByNorm, auditByNorm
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
				if len(qPages) == 0 {
					mu.Lock()
					auditByNorm[k] = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "pages_unavailable"}
					mu.Unlock()
					completed.Add(1)
					continue
				}
				rc, rcErr := RecheckSingleQuestion(ctx, RecheckQuestionInput{
					Engine: w.Deps.Engine, Ask: rcAsk, Config: *rcCfg, ModelName: rcCfg.Model,
					Pages: qPages, References: refImages, QuestionNo: row.QuestionNo,
					ExpectedMaxScore: row.MaxScore, Standard: std,
					Primary: RecheckPrimarySummary{
						QuestionNo: row.QuestionNo, Verdict: row.Verdict, Score: row.Score,
						MaxScore: row.MaxScore, Status: row.Status, StudentAnswerLatex: row.StudentAnswerLatex,
						StudentSteps: row.StudentSteps, StepScores: row.StepScores, PartResults: row.PartResults,
						ErrorTag: row.ErrorTag, Comment: row.Comment,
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
				mu.Lock()
				if rcErr != nil || rc == nil {
					auditByNorm[k] = RecheckAuditRecord{
						Status: RecheckAuditFailed, Reason: SanitizeRecheckErrorReason(rcErr),
					}
				} else {
					byNorm[k] = recheckEntry{Recheck: rc, StdSig: sig}
					if rc.Agreed {
						auditByNorm[k] = RecheckAuditRecord{Status: RecheckAuditAgreed, Reason: ""}
					} else {
						auditByNorm[k] = RecheckAuditRecord{Status: RecheckAuditDisagreed, Reason: rc.AuditReason}
					}
				}
				mu.Unlock()
				completed.Add(1)
			}
		}()
	}
	wg.Wait()
	return byNorm, metasByNorm, auditByNorm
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
