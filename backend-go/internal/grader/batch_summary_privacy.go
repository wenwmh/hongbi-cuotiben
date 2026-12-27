package grader

import (
	"context"
	"crypto/rand"
	"fmt"
	"math/big"
	"regexp"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

var (
	reSummaryEmail      = regexp.MustCompile(`[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}`)
	reSummaryIDNum      = regexp.MustCompile(`\d{17}[\dXx]`)
	reSummaryPhone      = regexp.MustCompile(`(?:\+?86[-\s]?)?1[3-9]\d{9}`)
	reSummaryAlias      = regexp.MustCompile(`学生[1-9]\d*`)
	reSummaryTokenSplit = regexp.MustCompile(`[\s·•\-_./\\()（）【】\[\],，、:：;；<>]+`)
)

var summaryStopwords = map[string]bool{
	"学生": true, "同学": true, "班级": true,
}

type summaryRosterEntry struct {
	Label     string
	StudentID *string
}

// batchStudentAnonymizer generates ephemeral, per-request randomized student aliases (学生1, 学生2, ...)
// so real student names, usernames, and emails are never transmitted to third-party AI providers (#108).
type batchStudentAnonymizer struct {
	aliasBySubID     map[string]string
	realLabelByAlias map[string]string
	sensitiveTokens  []string // descending rune length for boundary-safe redaction
}

func loadBatchRosterForRedaction(ctx context.Context, pool *pgxpool.Pool, batchID string) []summaryRosterEntry {
	if pool == nil || batchID == "" {
		return nil
	}
	rows, err := pool.Query(ctx, `SELECT label, student_id FROM submissions WHERE batch_id = $1`, batchID)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []summaryRosterEntry
	for rows.Next() {
		var e summaryRosterEntry
		if rows.Scan(&e.Label, &e.StudentID) == nil {
			out = append(out, e)
		}
	}
	return out
}

func newBatchStudentAnonymizer(
	ctx context.Context,
	q *sqlcgen.Queries,
	doneSubs []sqlcgen.ListSubmissionsByBatchAndStatusRow,
	extraRoster ...summaryRosterEntry,
) *batchStudentAnonymizer {
	n := len(doneSubs)
	perm := cryptoPerm(n)
	an := &batchStudentAnonymizer{
		aliasBySubID:     make(map[string]string, n),
		realLabelByAlias: make(map[string]string, n),
	}
	tokenSet := make(map[string]bool)
	addSafeToken := func(raw string, strict bool) {
		t := strings.TrimSpace(raw)
		if t == "" || summaryStopwords[t] || !isSafePIIToken(t, strict) {
			return
		}
		tokenSet[t] = true
	}
	addIdentity := func(label string, studentID *string, seenUsers map[string]bool) {
		lbl := strings.TrimSpace(label)
		if lbl != "" {
			addSafeToken(lbl, false)
			noExt := strings.TrimSpace(rePIIFileExt.ReplaceAllString(lbl, ""))
			if noExt != "" {
				addSafeToken(noExt, false)
				for _, seg := range reSummaryTokenSplit.Split(noExt, -1) {
					addSafeToken(seg, true)
				}
			}
		}
		if studentID != nil && *studentID != "" && !seenUsers[*studentID] {
			seenUsers[*studentID] = true
			if q != nil {
				if u, err := q.GetUserByID(ctx, *studentID); err == nil {
					addSafeToken(u.DisplayName, false)
					uname := strings.TrimSpace(u.Username)
					addSafeToken(uname, false)
					for _, seg := range reSummaryTokenSplit.Split(uname, -1) {
						addSafeToken(seg, true)
					}
				}
			}
		}
	}

	seenUsers := make(map[string]bool)
	for pos, subIdx := range perm {
		sub := doneSubs[subIdx]
		alias := fmt.Sprintf("学生%d", pos+1)
		an.aliasBySubID[sub.ID] = alias
		an.realLabelByAlias[alias] = sub.Label
		addIdentity(sub.Label, sub.StudentID, seenUsers)
	}
	// Also include non-done submissions in the same batch in redaction vocabulary (#108 P1-2).
	for _, extra := range extraRoster {
		addIdentity(extra.Label, extra.StudentID, seenUsers)
	}

	an.sensitiveTokens = make([]string, 0, len(tokenSet))
	for t := range tokenSet {
		an.sensitiveTokens = append(an.sensitiveTokens, t)
	}
	sort.Slice(an.sensitiveTokens, func(i, j int) bool {
		ri, rj := len([]rune(an.sensitiveTokens[i])), len([]rune(an.sensitiveTokens[j]))
		if ri != rj {
			return ri > rj
		}
		return an.sensitiveTokens[i] < an.sensitiveTokens[j]
	})
	return an
}

func (a *batchStudentAnonymizer) AliasFor(subID string) string {
	if a == nil {
		return ""
	}
	return a.aliasBySubID[subID]
}

// RedactText strips known student labels/usernames with boundary protection (preserving LaTeX/scores/stopwords),
// then redacts 18-digit IDs (before 11-digit phones!), phones, and emails (#108 P1-2).
func (a *batchStudentAnonymizer) RedactText(raw string) string {
	s := raw
	if a != nil {
		for _, tok := range a.sensitiveTokens {
			if tok == "" {
				continue
			}
			s = replaceTokenCaseInsensitiveBoundary(s, tok, "[学生]")
		}
	}
	// Redact 18-digit ID numbers BEFORE 11-digit phones so 13x/14x/15x ID prefixes never leak trailing 7 digits.
	s = replaceDigitBounded(s, reSummaryIDNum, "[已脱敏证件号]")
	s = replaceDigitBounded(s, reSummaryPhone, "[已脱敏手机号]")
	s = reSummaryEmail.ReplaceAllString(s, "[已脱敏邮箱]")
	return s
}

func replaceDigitBounded(src string, re *regexp.Regexp, repl string) string {
	locs := re.FindAllStringIndex(src, -1)
	if len(locs) == 0 {
		return src
	}
	isDigit := func(b byte) bool { return b >= '0' && b <= '9' }
	var b strings.Builder
	b.Grow(len(src))
	last := 0
	for _, loc := range locs {
		start, end := loc[0], loc[1]
		leftBlocked := start > 0 && isDigit(src[start-1])
		rightBlocked := end < len(src) && isDigit(src[end])
		if leftBlocked || rightBlocked {
			continue
		}
		b.WriteString(src[last:start])
		b.WriteString(repl)
		last = end
	}
	b.WriteString(src[last:])
	return b.String()
}

// RestoreSummary maps ephemeral aliases (学生1, ...) back to local teacher-facing labels in a SINGLE pass
// with greedy digit matching (preventing 学生1 -> 学生18 prefix collisions and cascading swaps) (#108 P1-1).
func (a *batchStudentAnonymizer) RestoreSummary(summary *BatchAISummary) {
	if a == nil || summary == nil {
		return
	}
	restoreText := func(s string) string {
		return reSummaryAlias.ReplaceAllStringFunc(s, func(alias string) string {
			if realLabel, ok := a.realLabelByAlias[alias]; ok && realLabel != "" {
				return realLabel
			}
			return alias
		})
	}
	summary.Overview = restoreText(summary.Overview)
	for i := range summary.WeakQuestions {
		summary.WeakQuestions[i].Issue = restoreText(summary.WeakQuestions[i].Issue)
		summary.WeakQuestions[i].Advice = restoreText(summary.WeakQuestions[i].Advice)
	}
	for i := range summary.AttentionStudents {
		lbl := strings.TrimSpace(summary.AttentionStudents[i].Label)
		if realLabel, ok := a.realLabelByAlias[lbl]; ok && realLabel != "" {
			summary.AttentionStudents[i].Label = realLabel
		} else {
			summary.AttentionStudents[i].Label = restoreText(summary.AttentionStudents[i].Label)
		}
		summary.AttentionStudents[i].Reason = restoreText(summary.AttentionStudents[i].Reason)
	}
	for i := range summary.TeachingAdvice {
		summary.TeachingAdvice[i] = restoreText(summary.TeachingAdvice[i])
	}
}

func cryptoPerm(n int) []int {
	perm := make([]int, n)
	for i := 0; i < n; i++ {
		perm[i] = i
	}
	for i := n - 1; i > 0; i-- {
		jBig, err := rand.Int(rand.Reader, big.NewInt(int64(i+1)))
		if err != nil {
			continue
		}
		j := int(jBig.Int64())
		perm[i], perm[j] = perm[j], perm[i]
	}
	return perm
}
