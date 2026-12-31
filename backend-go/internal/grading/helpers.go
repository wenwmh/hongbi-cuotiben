package grading

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

const (
	solveLeaseDuration            = 5 * time.Minute
	anchorFallbackPositionWarning = "当前作答切片由题位纵坐标估算生成，建议核对原卷或手动重框"
	inconsistentStandardMsg       = "原题与当前试卷不一致，请核对历史题目后手动改判"
	studentStepsMaxTotalChars     = 24000
)

var (
	validIDRe       = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	safeSliceSegRe  = regexp.MustCompile(`[^a-zA-Z0-9_-]`)
	allowedVerdicts = map[string]bool{
		"correct": true, "partial": true, "wrong": true, "blank": true, "review": true,
	}
	allowedErrorTags = map[string]bool{
		"calculation": true, "concept": true, "reading": true,
		"case_miss": true, "strategy": true, "blank": true, "other": true,
	}
	allowedQuestionKinds = map[string]bool{
		"choice": true, "boolean": true, "fill": true, "written": true,
	}
)

func validateID(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if !validIDRe.MatchString(trimmed) {
		return "", errBadRequest("数据校验失败")
	}
	return trimmed, nil
}

func validateUUID(raw string) error {
	if _, err := uuid.Parse(strings.TrimSpace(raw)); err != nil {
		return errBadRequest("数据校验失败")
	}
	return nil
}

func checkOwner(actor Actor, ownerID string) error {
	if actor.Role != "admin" && actor.ID != ownerID {
		return errForbidden("没有权限")
	}
	return nil
}

func formatTime(t time.Time) string {
	return t.UTC().Truncate(time.Millisecond).Format("2006-01-02T15:04:05.000Z")
}

func nextUpdatedAt(nowTime time.Time, prev ...time.Time) time.Time {
	best := nowTime.UTC().Truncate(time.Millisecond)
	for _, p := range prev {
		if p.IsZero() {
			continue
		}
		candidate := p.UTC().Truncate(time.Millisecond).Add(time.Millisecond)
		if candidate.After(best) {
			best = candidate
		}
	}
	return best
}

func parseISO(raw string) (time.Time, error) {
	t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(raw))
	if err != nil {
		return time.Time{}, errBadRequest("数据校验失败")
	}
	return t.UTC().Truncate(time.Millisecond), nil
}

func updatedAtEqual(expected string, actual time.Time) bool {
	if formatTime(actual) == strings.TrimSpace(expected) {
		return true
	}
	t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(expected))
	if err != nil {
		return false
	}
	return t.UTC().Truncate(time.Millisecond).Equal(actual.UTC().Truncate(time.Millisecond))
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func strPtr(s string) *string {
	v := s
	return &v
}

func optStrPtr(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

func mustJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		return []byte("null")
	}
	return b
}

func isNullJSON(raw []byte) bool {
	s := strings.TrimSpace(string(raw))
	return s == "" || s == "null"
}

func noNul(s string) bool {
	return !strings.ContainsRune(s, 0)
}

func safeTruncateCodePoints(text string, maxChars int) string {
	clean := strings.ToValidUTF8(text, "\uFFFD")
	if utf8.RuneCountInString(clean) <= maxChars {
		return clean
	}
	runes := []rune(clean)
	return string(runes[:maxChars])
}

func isAutoDraftPaper(p *sqlcgen.Paper) bool {
	if p == nil || p.SourceKind != "draft" {
		return false
	}
	var srcs []SourceAsset
	if err := json.Unmarshal(p.SourceFiles, &srcs); err != nil {
		return false
	}
	return len(srcs) == 0
}

func parseDraftStandard(raw []byte) *DraftStandard {
	if isNullJSON(raw) {
		return nil
	}
	var ds DraftStandard
	if err := json.Unmarshal(raw, &ds); err != nil {
		return nil
	}
	if ds.Questions == nil {
		ds.Questions = []DraftStandardQuestion{}
	}
	for i := range ds.Questions {
		if ds.Questions[i].Rubric == nil {
			ds.Questions[i].Rubric = []RubricItem{}
		}
	}
	return &ds
}

func isSolveLeaseActive(raw []byte, nowTime time.Time) bool {
	ds := parseDraftStandard(raw)
	if ds == nil || (ds.Status != "solving" && ds.Status != "generating") {
		return false
	}
	if ds.SolvingStartedAt == nil || strings.TrimSpace(*ds.SolvingStartedAt) == "" {
		return false
	}
	started, err := time.Parse(time.RFC3339Nano, *ds.SolvingStartedAt)
	if err != nil {
		return false
	}
	return nowTime.Sub(started) < solveLeaseDuration
}

// The base sqlc row omits the audit columns. Callers with a review projection
// can also identify missing pages without relying on a localized comment.
func isUnlocatedMissedResult(r sqlcgen.QuestionResult, review ...ReviewProjection) bool {
	if len(review) > 0 && review[0].ReviewReasonCode == "missing_page" {
		return true
	}
	pages := parseIntSlice(r.Pages)
	if len(pages) == 0 {
		return true
	}
	return isNullJSON(r.AiMeta) &&
		!r.TeacherOverridden &&
		r.AnchorY == nil &&
		r.Score == nil &&
		r.Verdict == "review" &&
		len(pages) == 1 &&
		pages[0] == 1 &&
		(strings.Contains(r.Comment, "AI 漏判本题") || strings.Contains(r.Comment, "疑似缺页未交") ||
			strings.Contains(r.Comment, "未检测到第"))
}

func extractResultPositionWarning(r sqlcgen.QuestionResult) string {
	if !isNullJSON(r.AiMeta) {
		var meta struct {
			PositionWarning string `json:"positionWarning"`
		}
		if json.Unmarshal(r.AiMeta, &meta) == nil && strings.TrimSpace(meta.PositionWarning) != "" {
			return strings.TrimSpace(meta.PositionWarning)
		}
	}
	regs := parseAnswerRegions(r.AnswerRegions)
	for _, reg := range regs {
		if strings.TrimSpace(reg.Warning) != "" {
			return strings.TrimSpace(reg.Warning)
		}
	}
	if len(regs) > 0 {
		allFallback := true
		for _, reg := range regs {
			if reg.Source != "anchor_fallback" {
				allFallback = false
				break
			}
		}
		if allFallback {
			return anchorFallbackPositionWarning
		}
	}
	return ""
}

func shouldPersistAnswerSlice(verdict, status string, hasPositionWarning, hasTeacherRegion bool) bool {
	return verdict != "correct" || status == "needs_review" || hasPositionWarning || hasTeacherRegion
}

func buildAnswerSliceKey(submissionID, questionNo string) string {
	seg := safeSliceSegRe.ReplaceAllString(questionNo, "_")
	if len(seg) > 32 {
		seg = seg[:32]
	}
	if seg == "" {
		seg = "q"
	}
	return fmt.Sprintf("submissions/%s/slices/%s-%s"+assets.CoveredSliceSuffix, submissionID, seg, uuid.NewString())
}

func buildAnswerSliceURL(r sqlcgen.QuestionResult) *string {
	regs := parseAnswerRegions(r.AnswerRegions)
	if r.AnswerSliceKey == nil && len(regs) == 0 && r.AnchorY == nil {
		return nil
	}
	ver := derefStr(r.AnswerSliceKey)
	if ver == "" {
		ver = formatTime(r.UpdatedAt)
	}
	u := "/api/results/" + url.PathEscape(r.ID) + "/slice"
	if ver != "" {
		u += "?v=" + url.QueryEscape(ver)
	}
	return &u
}

func submissionPageSet(sub sqlcgen.Submission) string {
	if id := derefStr(sub.RenderedPageSetID); id != "" {
		return id
	}
	return sub.ID
}

func (s *Service) lookupSubmissionPage(ctx context.Context, sub sqlcgen.Submission, number int) (assets.Page, error) {
	return assets.LookupPage(ctx, s.pool, "submission", sub.ID, submissionPageSet(sub), number)
}

func allocateUniqueIDs(rawIDs []string, fallbackPrefix string) []string {
	if fallbackPrefix == "" {
		fallbackPrefix = "r-"
	}
	res := make([]string, len(rawIDs))
	reserved := make(map[string]bool, len(rawIDs))
	for i, raw := range rawIDs {
		tr := strings.TrimSpace(raw)
		if tr != "" && validIDRe.MatchString(tr) && !reserved[tr] {
			reserved[tr] = true
			res[i] = tr
		}
	}
	for i, raw := range rawIDs {
		if res[i] != "" {
			continue
		}
		tr := strings.TrimSpace(raw)
		validBase := ""
		if tr != "" && validIDRe.MatchString(tr) {
			validBase = tr
		}
		var cand string
		if validBase != "" {
			for suffix := 2; ; suffix++ {
				tag := fmt.Sprintf("-%d", suffix)
				base := validBase
				if len(base) > 128-len(tag) {
					base = base[:128-len(tag)]
				}
				cand = base + tag
				if !reserved[cand] {
					break
				}
			}
		} else {
			for seq := i + 1; ; seq++ {
				cand = fmt.Sprintf("%s%d", fallbackPrefix, seq)
				if !reserved[cand] {
					break
				}
			}
		}
		reserved[cand] = true
		res[i] = cand
	}
	return res
}

func normalizeResultPages(anchorPage int, rawPages []int, maxPageCount int, anchorY *float64) (int, []int, *float64, error) {
	seen := make(map[int]bool, len(rawPages))
	unique := make([]int, 0, len(rawPages))
	for _, p := range rawPages {
		if p < 1 || p > 200 || (maxPageCount > 0 && p > maxPageCount) {
			return 0, nil, nil, errBadRequest("页码超出原卷总页数")
		}
		if !seen[p] {
			seen[p] = true
			unique = append(unique, p)
		}
	}
	sort.Ints(unique)
	if len(unique) > 40 {
		return 0, nil, nil, errBadRequest("跨页页码数量超出上限（40 页）")
	}
	if len(unique) == 0 {
		return anchorPage, []int{anchorPage}, anchorY, nil
	}
	if seen[anchorPage] {
		return anchorPage, unique, anchorY, nil
	}
	return unique[0], unique, nil, nil
}

func validateGradePromptTemplateTx(ctx context.Context, q *sqlcgen.Queries, ownerID, templateID string) error {
	if tpl, ok := prompts.GetBuiltinTemplate(templateID); ok {
		if tpl.Scope != prompts.ScopeGrade {
			return errBadRequest("所选模板适用于「试卷提取」，与当前场景「批改口径」不匹配")
		}
		return nil
	}
	tpl, err := q.LockPromptTemplateByID(ctx, templateID)
	if err != nil {
		if db.IsNotFound(err) {
			return errBadRequest("指定的 Prompt 模板不存在")
		}
		return err
	}
	if tpl.OwnerID != ownerID {
		return errForbidden("没有权限")
	}
	if tpl.Scope != prompts.ScopeGrade {
		return errBadRequest("所选模板适用于「试卷提取」，与当前场景「批改口径」不匹配")
	}
	return nil
}

func resolveProviderAvailable(ctx context.Context, q *sqlcgen.Queries, ownerID, providerID string) (bool, error) {
	row, err := q.GetProviderWithOwner(ctx, providerID)
	if err != nil {
		if db.IsNotFound(err) {
			return false, nil
		}
		return false, err
	}
	if row.OwnerDisabled {
		return false, nil
	}
	return row.OwnerID == ownerID || row.Shared, nil
}

func naturalQuestionCompare(a, b string) int {
	return papers.ComparePaperQuestionNos(a, b)
}

func normalizeQuestionNo(no string) string {
	return qno.CanonicalSlotNo(no)
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func isValidScore(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 && v <= 100000
}
