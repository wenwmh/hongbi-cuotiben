package grader

import (
	"context"
	"crypto/rand"
	"fmt"
	"math/big"
	"regexp"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

var (
	reSummaryEmail    = regexp.MustCompile(`[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}`)
	reSummaryPhone    = regexp.MustCompile(`(?:\+?86[-\s]?)?1[3-9]\d{9}`)
	reSummaryIDNum    = regexp.MustCompile(`\b\d{17}[\dXx]\b`)
	reLabelTokenSplit = regexp.MustCompile(`[\s()（）【】\[\],，、/|:：<>]+`)
)

var genericLabelStopwords = map[string]bool{
	"学生": true, "同学": true, "答卷": true, "试卷": true, "作业": true, "班级": true,
}

// batchStudentAnonymizer generates ephemeral, per-request randomized student aliases (学生1, 学生2, ...)
// so real student names, usernames, and emails are never transmitted to third-party AI providers (#108).
type batchStudentAnonymizer struct {
	aliasBySubID     map[string]string
	realLabelByAlias map[string]string
	orderedAliases   []string // descending length / index for safe replacement
	sensitiveTokens  []string // descending rune length for redaction
}

func newBatchStudentAnonymizer(ctx context.Context, q *sqlcgen.Queries, subs []sqlcgen.ListSubmissionsByBatchAndStatusRow) *batchStudentAnonymizer {
	n := len(subs)
	perm := cryptoPerm(n)
	an := &batchStudentAnonymizer{
		aliasBySubID:     make(map[string]string, n),
		realLabelByAlias: make(map[string]string, n),
		orderedAliases:   make([]string, 0, n),
	}
	tokenSet := make(map[string]bool)
	addToken := func(raw string) {
		t := strings.TrimSpace(raw)
		if len([]rune(t)) >= 2 && !genericLabelStopwords[t] {
			tokenSet[t] = true
		}
		for _, part := range reLabelTokenSplit.Split(t, -1) {
			p := strings.TrimSpace(part)
			if len([]rune(p)) >= 2 && !genericLabelStopwords[p] {
				tokenSet[p] = true
			}
		}
	}

	seenUserIDs := make(map[string]bool)
	for pos, subIdx := range perm {
		sub := subs[subIdx]
		alias := fmt.Sprintf("学生%d", pos+1)
		an.aliasBySubID[sub.ID] = alias
		an.realLabelByAlias[alias] = sub.Label
		an.orderedAliases = append(an.orderedAliases, alias)
		addToken(sub.Label)
		if sub.StudentID != nil && *sub.StudentID != "" && !seenUserIDs[*sub.StudentID] {
			seenUserIDs[*sub.StudentID] = true
			if q != nil {
				if u, err := q.GetUserByID(ctx, *sub.StudentID); err == nil {
					addToken(u.Username)
				}
			}
		}
	}
	// Replace longer aliases first (e.g. "学生10" before "学生1") when restoring locally.
	sort.Slice(an.orderedAliases, func(i, j int) bool {
		if len(an.orderedAliases[i]) != len(an.orderedAliases[j]) {
			return len(an.orderedAliases[i]) > len(an.orderedAliases[j])
		}
		return an.orderedAliases[i] > an.orderedAliases[j]
	})
	an.sensitiveTokens = make([]string, 0, len(tokenSet))
	for t := range tokenSet {
		an.sensitiveTokens = append(an.sensitiveTokens, t)
	}
	sort.Slice(an.sensitiveTokens, func(i, j int) bool {
		if len(an.sensitiveTokens[i]) != len(an.sensitiveTokens[j]) {
			return len(an.sensitiveTokens[i]) > len(an.sensitiveTokens[j])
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

// RedactText strips known student labels/usernames first, then emails, phones, and ID numbers before LLM transmission.
func (a *batchStudentAnonymizer) RedactText(raw string) string {
	s := raw
	if a != nil {
		for _, tok := range a.sensitiveTokens {
			if tok == "" {
				continue
			}
			s = replaceCaseInsensitive(s, tok, "[学生]")
		}
	}
	s = reSummaryEmail.ReplaceAllString(s, "[已脱敏邮箱]")
	s = reSummaryPhone.ReplaceAllString(s, "[已脱敏手机号]")
	s = reSummaryIDNum.ReplaceAllString(s, "[已脱敏证件号]")
	return s
}

// RestoreSummary maps ephemeral aliases (学生1, ...) back to local teacher-facing labels after LLM response.
func (a *batchStudentAnonymizer) RestoreSummary(summary *BatchAISummary) {
	if a == nil || summary == nil {
		return
	}
	restoreText := func(s string) string {
		for _, alias := range a.orderedAliases {
			if realLabel, ok := a.realLabelByAlias[alias]; ok && realLabel != "" {
				s = strings.ReplaceAll(s, alias, realLabel)
			}
		}
		return s
	}
	summary.Overview = restoreText(summary.Overview)
	for i := range summary.AttentionStudents {
		lbl := strings.TrimSpace(summary.AttentionStudents[i].Label)
		if realLabel, ok := a.realLabelByAlias[lbl]; ok && realLabel != "" {
			summary.AttentionStudents[i].Label = realLabel
		} else {
			summary.AttentionStudents[i].Label = restoreText(summary.AttentionStudents[i].Label)
		}
		summary.AttentionStudents[i].Reason = restoreText(summary.AttentionStudents[i].Reason)
	}
}

func replaceCaseInsensitive(src, target, repl string) string {
	if target == "" {
		return src
	}
	lowerSrc := strings.ToLower(src)
	lowerTarget := strings.ToLower(target)
	if !strings.Contains(lowerSrc, lowerTarget) {
		return src
	}
	// If lowercasing changed byte lengths (rare Unicode), fall back to exact replacement.
	if len(lowerSrc) != len(src) || len(lowerTarget) != len(target) {
		return strings.ReplaceAll(src, target, repl)
	}
	var b strings.Builder
	b.Grow(len(src))
	pos := 0
	for {
		idx := strings.Index(lowerSrc[pos:], lowerTarget)
		if idx < 0 {
			b.WriteString(src[pos:])
			break
		}
		b.WriteString(src[pos : pos+idx])
		b.WriteString(repl)
		pos += idx + len(target)
	}
	return b.String()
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
