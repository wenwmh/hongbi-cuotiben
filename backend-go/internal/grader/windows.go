package grader

import (
	"context"
	"errors"
	"fmt"
	"sort"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

// AskFunc abstracts ReActEngine.Run for production and deterministic mock/eval execution.
type AskFunc func(ctx context.Context, req agent.RunRequest) (*agent.RunResult, error)

// GradingInput mirrors packages/pi-grader/src/grading.ts GradingInput.
type GradingInput struct {
	Engine                *agent.ReActEngine
	Ask                   AskFunc
	Config                agent.ModelConfig
	PromptCacheKey        string
	Pages                 []agent.PageImage
	References            []agent.PageImage
	Questions             []StandardItem
	CalibrationExamples   []CalibrationExample
	ReferenceText         string
	Instructions          string
	PromptBody            string
	HighRes               bool
	Tools                 []agent.ToolDef
	ExecuteTool           agent.ToolExecutor
	OnProgress            func(text string)
	OnMeta                func(meta *AIMeta)
	OnAnswerSheetDetected func(notice string)
	OnDetectedStudentName func(name string)
}

type WindowOptions struct {
	HighRes    bool
	MaxSingle  int
	WindowSize int
	Stride     int
}

// Windows slices pages into overlapping sliding windows matching packages/pi-grader/src/grading.ts windows().
func Windows[T any](pages []T, opts WindowOptions) ([][]T, error) {
	if len(pages) == 0 || len(pages) > 200 {
		return nil, errors.New("原卷页数不合法")
	}
	maxSingle := opts.MaxSingle
	if maxSingle == 0 {
		if opts.HighRes {
			maxSingle = 4
		} else {
			maxSingle = 8
		}
	}
	windowSize := opts.WindowSize
	if windowSize == 0 {
		if opts.HighRes {
			windowSize = 4
		} else {
			windowSize = 6
		}
	}
	stride := opts.Stride
	if stride == 0 {
		if opts.HighRes {
			stride = 3
		} else {
			stride = 5
		}
	}
	if maxSingle < 1 || windowSize < 1 || stride < 1 {
		return nil, errors.New("滑窗参数必须为正整数")
	}
	if stride > windowSize {
		return nil, errors.New("滑窗步长不得大于窗口大小")
	}
	if len(pages) <= maxSingle {
		cp := append([]T(nil), pages...)
		return [][]T{cp}, nil
	}
	var res [][]T
	for i := 0; i < len(pages); i += stride {
		end := min(len(pages), i+windowSize)
		cp := append([]T(nil), pages[i:end]...)
		res = append(res, cp)
		if i+windowSize >= len(pages) {
			break
		}
	}
	return res, nil
}

func runAsk(ctx context.Context, ask AskFunc, eng *agent.ReActEngine, req agent.RunRequest) (*agent.RunResult, error) {
	if ask != nil {
		return ask(ctx, req)
	}
	if eng == nil {
		eng = agent.NewReActEngine(nil)
	}
	return eng.Run(ctx, req)
}

func isOutputTruncatedErr(err error) bool {
	var pe *agent.ProviderError
	return errors.As(err, &pe) && pe.Truncated
}

// GradeWindows executes sliding-window grading with automatic split-on-truncation and orphan meta capture.
func GradeWindows(ctx context.Context, input GradingInput) (map[string]GradedQuestion, error) {
	unique := make(map[string]GradedQuestion)
	var order []string
	var windowMetas []*AIMeta

	disambigQs, synthToSlot, slotsByNorm, hasDups := disambiguateStandardsForWindow(input.Questions)
	origBySlotID := make(map[string]StandardItem, len(input.Questions))
	for _, q := range input.Questions {
		if q.PaperItemID != "" {
			origBySlotID[q.PaperItemID] = q
		}
	}
	winInput := input
	if hasDups {
		winInput.Questions = disambigQs
	}
	assignedSlotPages := make(map[string]map[int]bool)

	queue, err := Windows(input.Pages, WindowOptions{HighRes: input.HighRes})
	if err != nil {
		return nil, err
	}
	for len(queue) > 0 {
		pages := queue[0]
		queue = queue[1:]
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		rows, meta, err := GradeWindow(ctx, winInput, pages, "", false, nil)
		if err != nil {
			if len(pages) > 1 && isOutputTruncatedErr(err) {
				mid := (len(pages) + 1) / 2
				if input.OnProgress != nil {
					input.OnProgress(fmt.Sprintf("第 %d–%d 页 输出达到长度上限，自动拆分为两段重试", pages[0].Page, pages[len(pages)-1].Page))
				}
				queue = append([][]agent.PageImage{pages[:mid], pages[mid:]}, queue...)
				continue
			}
			return nil, err
		}
		if meta != nil {
			windowMetas = append(windowMetas, meta)
		}
		seenInWin := make(map[string]bool, len(rows))
		for _, r := range rows {
			slotKey := ""
			rowPages := collectRowPages(r)
			if r.PaperItemID != "" {
				if orig, ok := origBySlotID[r.PaperItemID]; ok {
					r.QuestionNo = orig.No
					r.PaperItemID = orig.PaperItemID
					slotKey = "slot:" + orig.PaperItemID
					recordAssignedSlotPages(assignedSlotPages, slotKey, rowPages)
				}
			}
			if slotKey == "" && hasDups {
				nk := NormalizeQuestionNo(r.QuestionNo)
				cands := slotsByNorm[nk]
				if len(cands) > 1 && r.PaperItemID == "" {
					// LLM emitted bare repeated questionNo (e.g. "1." twice) instead of "M2-1":
					// bind in reading order across distinct slots (formal or unslotted DraftStandard),
					// or reuse a slot whose tracked page set overlaps r.Page/r.Pages across overlapping windows.
					var picked *disambigSlot
					for i := range cands {
						sk := cands[i].slotKey
						if !seenInWin[sk] && hasPageOverlap(assignedSlotPages[sk], rowPages) {
							picked = &cands[i]
							break
						}
					}
					if picked == nil {
						for i := range cands {
							sk := cands[i].slotKey
							if !seenInWin[sk] && len(assignedSlotPages[sk]) == 0 {
								picked = &cands[i]
								break
							}
						}
					}
					if picked == nil {
						for i := range cands {
							sk := cands[i].slotKey
							if !seenInWin[sk] {
								picked = &cands[i]
								break
							}
						}
					}
					if picked == nil {
						picked = &cands[len(cands)-1]
					}
					r.QuestionNo = picked.orig.No
					r.PaperItemID = picked.orig.PaperItemID
					slotKey = picked.slotKey
					recordAssignedSlotPages(assignedSlotPages, slotKey, rowPages)
				} else if origSlot, isSynth := synthToSlot[nk]; isSynth {
					r.QuestionNo = origSlot.orig.No
					r.PaperItemID = origSlot.orig.PaperItemID
					slotKey = origSlot.slotKey
					recordAssignedSlotPages(assignedSlotPages, slotKey, rowPages)
				} else if r.PaperItemID != "" {
					recordAssignedSlotPages(assignedSlotPages, "slot:"+r.PaperItemID, rowPages)
				}
			}
			key := NormalizeQuestionNo(r.QuestionNo)
			if slotKey != "" {
				key = slotKey
			} else if r.PaperItemID != "" {
				key = "slot:" + r.PaperItemID
			} else if !hasDups {
				if std := MatchStandard(r.QuestionNo, input.Questions); std != nil && std.PaperItemID != "" {
					if _, exists := unique["slot:"+std.PaperItemID]; exists {
						key = "slot:" + std.PaperItemID
						r.PaperItemID = std.PaperItemID
					}
				}
			}
			dupInWin := seenInWin[key]
			seenInWin[key] = true
			if existing, ok := unique[key]; ok {
				merged := MergeDuplicateQuestion(existing, r)
				merged.PaperItemID = firstNonEmpty(existing.PaperItemID, r.PaperItemID)
				merged.SameWindowDuplicateCount = existing.SameWindowDuplicateCount + r.SameWindowDuplicateCount
				if dupInWin {
					merged.SameWindowDuplicateCount++
				}
				unique[key] = merged
			} else {
				unique[key] = r
				order = append(order, key)
			}
		}
	}
	if len(input.Questions) == 0 && len(unique) == 0 {
		return nil, errors.New("未在原卷中识别到可批改的题目，请检查是否为空白页或纯答题卡")
	}
	if len(windowMetas) > 0 && len(unique) > 0 {
		attachedIDs := make(map[string]bool)
		for _, row := range unique {
			if row.AIMeta != nil {
				if row.AIMeta.CallID != "" {
					attachedIDs[row.AIMeta.CallID] = true
				}
				for _, ex := range row.AIMeta.ExtraCalls {
					attachedIDs[ex.CallID] = true
				}
			}
		}
		var orphans []AICallUsage
		for idx, m := range windowMetas {
			if m == nil {
				continue
			}
			cid := m.CallID
			if cid == "" {
				cid = fmt.Sprintf("win-extra-%d-%d-%d-%d", idx, m.DurationMs, m.InputTokens, m.OutputTokens)
			}
			if attachedIDs[cid] {
				continue
			}
			attachedIDs[cid] = true
			orphans = append(orphans, AICallUsage{
				CallID: cid, DurationMs: m.DurationMs, InputTokens: m.InputTokens,
				CachedInputTokens: m.CachedInputTokens, OutputTokens: m.OutputTokens, CostUsd: m.CostUsd,
			})
		}
		if len(orphans) > 0 {
			for _, k := range order {
				row := unique[k]
				if row.AIMeta != nil {
					cp := *row.AIMeta
					cp.ExtraCalls = append(append([]AICallUsage(nil), cp.ExtraCalls...), orphans...)
					row.AIMeta = &cp
					unique[k] = row
					break
				}
			}
		}
	}
	return unique, nil
}

func collectRowPages(r GradedQuestion) []int {
	pages := make([]int, 0, 1+len(r.Pages))
	if r.Page > 0 {
		pages = append(pages, r.Page)
	}
	for _, p := range r.Pages {
		if p > 0 {
			pages = append(pages, p)
		}
	}
	return sortIntsUniq(pages)
}

func recordAssignedSlotPages(assigned map[string]map[int]bool, slotKey string, pages []int) {
	if slotKey == "" || len(pages) == 0 {
		return
	}
	set := assigned[slotKey]
	if set == nil {
		set = make(map[int]bool, len(pages))
		assigned[slotKey] = set
	}
	for _, p := range pages {
		if p > 0 {
			set[p] = true
		}
	}
}

func hasPageOverlap(set map[int]bool, pages []int) bool {
	if len(set) == 0 {
		return false
	}
	for _, p := range pages {
		if set[p] {
			return true
		}
	}
	return false
}

func sortIntsUniq(in []int) []int {
	seen := make(map[int]bool, len(in))
	out := make([]int, 0, len(in))
	for _, n := range in {
		if !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	sort.Ints(out)
	return out
}
