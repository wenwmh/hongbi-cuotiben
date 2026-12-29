package grader

import (
	"context"
	"encoding/base64"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

type recheckEntry struct {
	Recheck *QuestionRecheck
	StdSig  string
}

var ambiguousFill = regexp.MustCompile("略|开放|不唯一|合理即可|见解[析答]|[，,;；或\\n]")
var alteredReading = regexp.MustCompile("(?i)划去|划掉|涂抹|擦除|修改|改写|重写|覆盖|红笔|订正|冲突|划痕|不清|不明|难以|待核|需确认|疑问|可能|疑点|潦草|残留|重叠|拿不准|low confidence|[?？]|eras(ed|ure)|crossed out|overwrit")

// The primary grader exposes needs_review and position/reading warnings, not
// a numeric confidence. Require consistent evidence before waiving vision.
func localRecheckReason(row GradedQuestion, std *StandardItem) string {
	if std == nil || (std.Kind != "choice" && std.Kind != "fill") ||
		row.Status != "ok" || row.PrimaryStatus == "needs_review" || row.Score == nil ||
		row.MaxScore <= 0 || row.HasIncompletePages || row.PageOverflowed || len(row.DroppedPages) > 0 ||
		row.SameWindowDuplicateCount > 0 || ExtractResultPositionWarning(row) != "" ||
		len(row.PartResults)+len(row.StudentSteps)+len(row.StepScores) > 0 ||
		len(std.Parts)+len(std.Rubric) > 0 || !SameScore(std.MaxScore, row.MaxScore) {
		return ""
	}
	text := strings.Join([]string{row.Comment, row.StudentAnswerLatex, derefStr(row.ErrorTag), derefStr(row.WrongExcerptLatex)}, " ")
	if hasReadingConcern(text) || alteredReading.MatchString(text) {
		return ""
	}
	answer := strings.TrimSpace(row.StudentAnswerLatex)
	if row.Verdict == "blank" && *row.Score == 0 && row.SelectedOption == nil &&
		(answer == "" || answer == "未答" || answer == "空白" || answer == "未作答") && derefStr(row.WrongExcerptLatex) == "" {
		return "local_verified_blank"
	}
	if row.Verdict != "correct" || !SameScore(*row.Score, row.MaxScore) || derefStr(row.ErrorTag) != "" {
		return ""
	}
	want := normalizeReading(std.AnswerLatex)
	if want == "" || normalizeReading(answer) != want {
		return ""
	}
	switch std.Kind {
	case "choice":
		if len(want) == 1 && want[0] >= 'A' && want[0] <= 'H' && (row.SelectedOption == nil || *row.SelectedOption == want) {
			return "local_verified_choice"
		}
	case "fill":
		if row.SelectedOption == nil && utf8.RuneCountInString(std.AnswerLatex) <= 32 && !ambiguousFill.MatchString(std.AnswerLatex) {
			return "local_verified_fill"
		}
	}
	return ""
}

func tierRechecks(rows []GradedQuestion, standards map[string]*StandardItem, limit int, audits map[string]RecheckAuditRecord) []GradedQuestion {
	var targets []GradedQuestion
	for _, row := range rows {
		key := NormalizeQuestionNo(row.QuestionNo)
		reason := ""
		switch {
		case row.HasIncompletePages:
			reason = "incomplete_pages"
		case IsUnlocatedMissedResult(row.AIMeta, false, row.AnchorY, row.Score, row.Verdict, row.Pages, row.Comment):
			reason = "unlocated_missed"
		default:
			reason = localRecheckReason(row, standards[key])
		}
		if reason != "" {
			audits[key] = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: reason}
			continue
		}
		targets = append(targets, row)
	}
	// Preserve review-first, then high-mark priority, including small losses
	// previously filtered out by ShouldAdversarialRecheck.
	sort.SliceStable(targets, func(i, j int) bool {
		a, b := targets[i], targets[j]
		if (a.Status == "needs_review") != (b.Status == "needs_review") {
			return a.Status == "needs_review"
		}
		return a.MaxScore > b.MaxScore
	})
	limit = min(len(targets), max(0, limit))
	for _, row := range targets[limit:] {
		audits[NormalizeQuestionNo(row.QuestionNo)] = RecheckAuditRecord{Status: RecheckAuditSkipped, Reason: "budget_exceeded"}
	}
	return targets[:limit]
}

func incompleteRecheckMessage(audit RecheckAuditRecord) string {
	switch audit.Status {
	case RecheckAuditFailed:
		return "独立复核调用失败，请教师人工核对原卷。"
	case RecheckAuditSkipped:
		switch audit.Reason {
		case "local_verified_choice", "local_verified_fill", "local_verified_blank":
			return ""
		case "incomplete_pages", "unlocated_missed":
			// Reconciliation already marks these for review and explains why.
			return ""
		case "budget_exceeded":
			return "已达单卷独立复核上限，请教师人工核对原卷。"
		case "provider_unavailable":
			return "独立复核模型不可用，请教师人工核对原卷。"
		default:
			return "独立复核未完成，请教师人工核对原卷。"
		}
	}
	return ""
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
	targets := tierRechecks(preRows, stdMap, MaxRecheckPerSubmission, auditByNorm)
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
			auditByNorm[NormalizeQuestionNo(t.QuestionNo)] = RecheckAuditRecord{Status: status, Reason: reason}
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
				row := targets[idx]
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
					if rc.AIMeta != nil && len(metasByNorm[k]) == 0 {
						metasByNorm[k] = append(metasByNorm[k], rc.AIMeta)
					}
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
			if _, full, err := deps.ReadSubmissionPageBytes(ctx, sub.ID, sub.RenderedPageSetID, n, "full"); err == nil && windowBytes+len(full) <= RegradeWindowFullBudget {
				buf = full
			} else {
				downgraded = true
			}
		}
		if len(buf) == 0 {
			_, prev, err := deps.ReadSubmissionPageBytes(ctx, sub.ID, sub.RenderedPageSetID, n, "preview")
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

// A window may cover many questions. Persist each real call once, including
// failed rechecks whose metadata would otherwise be indistinguishable from a
// merged primary window. Legacy calls without IDs use the admin view fallback.
type gradeUsageEvent struct {
	Stage string `json:"stage"`
	Model string `json:"model"`
	AICallUsage
}

type gradeUsage map[string]gradeUsageEvent

func (calls gradeUsage) add(stage string, meta *AIMeta) {
	if meta == nil {
		return
	}
	for _, extra := range meta.ExtraCalls {
		if extra.CallID != "" {
			calls[extra.CallID] = gradeUsageEvent{stage, meta.Model, extra}
		}
	}
	if meta.CallID != "" {
		calls[meta.CallID] = gradeUsageEvent{stage, meta.Model, AICallUsage{
			CallID: meta.CallID, InputTokens: meta.InputTokens, CachedInputTokens: meta.CachedInputTokens,
			OutputTokens: meta.OutputTokens, CostUsd: meta.CostUsd,
		}}
	}
}

func persistGradeUsage(ctx context.Context, tx pgx.Tx, owner string, in persistGradeInput) error {
	calls := make(gradeUsage)
	for _, row := range in.merged {
		calls.add("grade", row.AIMeta)
	}
	for _, metas := range in.recheckMetasByNorm {
		for _, meta := range metas {
			calls.add("recheck", meta)
		}
	}
	return calls.persist(ctx, tx, owner)
}

func (calls gradeUsage) persist(ctx context.Context, db sqlcgen.DBTX, owner string) error {
	if len(calls) == 0 {
		return nil
	}
	_, err := db.Exec(ctx, `INSERT INTO ai_usage_events
		(call_id, owner_id, stage, model, input_tokens, cached_input_tokens, output_tokens, cost_usd)
		SELECT key, $1, value->>'stage', value->>'model', greatest(0,(value->>'inputTokens')::bigint),
			greatest(0,least((value->>'inputTokens')::bigint, coalesce((value->>'cachedInputTokens')::bigint,0))),
			greatest(0,(value->>'outputTokens')::bigint), nullif(greatest(0,(value->>'costUsd')::float8),0)
		FROM jsonb_each($2::jsonb) ORDER BY key ON CONFLICT (call_id) DO NOTHING`, owner, calls)
	return err
}
