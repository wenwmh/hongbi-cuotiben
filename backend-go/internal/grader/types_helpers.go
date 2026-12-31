package grader

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
	"golang.org/x/text/unicode/norm"
)

// MarshalJSONNoEscape serializes v without HTML escaping (<, >, &).
func MarshalJSONNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

func mustMarshalNoEscape(v any) []byte {
	b, err := MarshalJSONNoEscape(v)
	if err != nil {
		return []byte("{}")
	}
	return b
}

func StripNul(s string) string { return strings.ReplaceAll(s, "\x00", "") }

func TruncateRunes(s string, maxRunes int) string {
	clean := StripNul(s)
	if !utf8.ValidString(clean) {
		clean = strings.ToValidUTF8(clean, "\uFFFD")
	}
	rs := []rune(clean)
	if len(rs) <= maxRunes {
		return clean
	}
	return string(rs[:maxRunes])
}

func ToScoreCents(n float64) int64 { return int64(math.Round(n * 100)) }
func SameScore(a, b float64) bool  { return ToScoreCents(a) == ToScoreCents(b) }
func RoundScore2(n float64) float64 {
	return float64(ToScoreCents(n)) / 100.0
}

var (
	reNormQSpace    = regexp.MustCompile(`\s+`)
	reStripQPrefix       = regexp.MustCompile(`^第\s*`)
	reStripQSuffix       = regexp.MustCompile(`\s*题$`)
	rePlaceholderQNo     = regexp.MustCompile(`(?i)^(?:未识别|未知|不明|无法识别|无题号|未标|待定|待确认|none|null|unknown|n/?a|\?+|？+)(?:题号?|题)?$`)
	rePlaceholderQSubstr = regexp.MustCompile(`(?i)未识别题号|未知题号|无法识别题号|题号不明|无题号`)
	reRubricSpaces       = regexp.MustCompile(`\s+`)
	reValidVerdict       = map[string]bool{"correct": true, "partial": true, "wrong": true, "blank": true, "review": true}
	reValidErrorTag      = map[string]bool{
		"calculation": true, "concept": true, "reading": true,
		"case_miss": true, "strategy": true, "blank": true, "other": true,
	}
	reDiagSecret = regexp.MustCompile(`(?i)(?:sk-[a-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})`)
)

func NormalizeQuestionNo(raw string) string {
	s := papers.NormalizeQuestionNo(StripNul(raw))
	s = reNormQSpace.ReplaceAllString(strings.TrimSpace(s), "")
	return strings.ToLower(s)
}

func StripQuestionDecor(no string) string {
	n := NormalizeQuestionNo(no)
	n = strings.TrimRight(n, ".。、．")
	n = reStripQPrefix.ReplaceAllString(n, "")
	n = reStripQSuffix.ReplaceAllString(n, "")
	return strings.TrimRight(n, ".。、．")
}

// IsPlaceholderQuestionNo detects unrecognized/placeholder question numbers emitted when stems or numbers are cut off.
func IsPlaceholderQuestionNo(raw string) bool {
	cleaned := strings.TrimSpace(StripNul(raw))
	if cleaned == "" {
		return true
	}
	if rePlaceholderQNo.MatchString(cleaned) || rePlaceholderQSubstr.MatchString(cleaned) {
		return true
	}
	bare := StripQuestionDecor(cleaned)
	return bare == "" || rePlaceholderQNo.MatchString(bare) || rePlaceholderQSubstr.MatchString(bare)
}

func NormalizeRubricStep(step string) string {
	s := norm.NFKC.String(StripNul(step))
	return strings.ToLower(strings.TrimSpace(reRubricSpaces.ReplaceAllString(s, "")))
}

func CompareQuestionNos(a, b string) int { return papers.ComparePaperQuestionNos(a, b) }

func AllocateUniqueIDs(rawIDs []string) []string {
	used := make(map[string]struct{}, len(rawIDs))
	out := make([]string, len(rawIDs))
	nextIdx := 1
	for i, raw := range rawIDs {
		cand := strings.TrimSpace(StripNul(raw))
		if cand != "" && len(cand) <= 64 {
			if _, ok := used[cand]; !ok {
				used[cand] = struct{}{}
				out[i] = cand
				continue
			}
		}
		for {
			gen := "r-" + strconv.Itoa(nextIdx)
			nextIdx++
			if _, ok := used[gen]; !ok {
				used[gen] = struct{}{}
				out[i] = gen
				break
			}
		}
	}
	return out
}

func SanitizeDiagnosticText(raw string) string {
	clean := StripNul(raw)
	clean = reDiagSecret.ReplaceAllString(clean, "[REDACTED]")
	return strings.TrimSpace(clean)
}

func SanitizeCallID(raw string) string {
	clean := StripNul(raw)
	if !utf8.ValidString(clean) {
		clean = strings.ToValidUTF8(clean, "\uFFFD")
	}
	rs := []rune(clean)
	if len(rs) <= 200 {
		return clean
	}
	sum := sha256.Sum256([]byte(clean))
	return string(rs[:160]) + "-" + hex.EncodeToString(sum[:16])
}

func AIMetaFromAgent(m agent.AIMeta) *AIMeta {
	out := &AIMeta{
		CallID:       SanitizeCallID(m.CallID),
		Model:        TruncateRunes(SanitizeDiagnosticText(m.Model), 200),
		DurationMs:   max(int64(0), m.DurationMs),
		InputTokens:  max(int64(0), m.InputTokens),
		OutputTokens: max(int64(0), m.OutputTokens),
	}
	if m.CachedInputTokens > 0 {
		v := m.CachedInputTokens
		out.CachedInputTokens = &v
	}
	if m.CostUsd >= 0 {
		c := m.CostUsd
		out.CostUsd = &c
	}
	if len(m.ToolCalls) > 0 {
		out.ToolCalls = make([]agent.ToolCallMeta, len(m.ToolCalls))
		for i, tc := range m.ToolCalls {
			out.ToolCalls[i] = agent.ToolCallMeta{
				Tool:       TruncateRunes(SanitizeDiagnosticText(tc.Tool), 128),
				Summary:    TruncateRunes(SanitizeDiagnosticText(tc.Summary), 400),
				DurationMs: max(int64(0), tc.DurationMs),
			}
		}
	}
	return out
}

func SanitizeAIMeta(raw *AIMeta) *AIMeta {
	if raw == nil {
		return nil
	}
	cp := *raw
	if cp.CallID != "" {
		cp.CallID = SanitizeCallID(cp.CallID)
	}
	cp.Model = TruncateRunes(SanitizeDiagnosticText(cp.Model), 200)
	if len(raw.ToolCalls) > 0 {
		cp.ToolCalls = make([]agent.ToolCallMeta, len(raw.ToolCalls))
		for i, tc := range raw.ToolCalls {
			cp.ToolCalls[i] = agent.ToolCallMeta{
				Tool:       TruncateRunes(SanitizeDiagnosticText(tc.Tool), 128),
				Summary:    TruncateRunes(SanitizeDiagnosticText(tc.Summary), 400),
				DurationMs: max(int64(0), tc.DurationMs),
			}
		}
	}
	if len(raw.ExtraCalls) > 0 {
		cp.ExtraCalls = make([]AICallUsage, len(raw.ExtraCalls))
		for i, ex := range raw.ExtraCalls {
			ex.CallID = SanitizeCallID(ex.CallID)
			cp.ExtraCalls[i] = ex
		}
	}
	if cp.PositionWarning != "" {
		cp.PositionWarning = TruncateRunes(SanitizeDiagnosticText(cp.PositionWarning), 400)
	}
	return &cp
}

func ExtractResultPositionWarning(row GradedQuestion) string {
	if w := strings.TrimSpace(row.PositionWarning); w != "" {
		return w
	}
	if row.AIMeta != nil && strings.TrimSpace(row.AIMeta.PositionWarning) != "" {
		return strings.TrimSpace(row.AIMeta.PositionWarning)
	}
	for _, rg := range row.AnswerRegions {
		if w := strings.TrimSpace(rg.Warning); w != "" {
			return w
		}
	}
	return ""
}

func FormatISOTime(t time.Time) string {
	return t.UTC().Truncate(time.Millisecond).Format(ISOTimeMillis)
}

func NextMonotonicTime(prevs ...time.Time) time.Time {
	now := time.Now().UTC().Truncate(time.Millisecond)
	var maxPrev time.Time
	for _, p := range prevs {
		if p.IsZero() {
			continue
		}
		pu := p.UTC().Truncate(time.Millisecond)
		if pu.After(maxPrev) {
			maxPrev = pu
		}
	}
	if !maxPrev.IsZero() && !now.After(maxPrev) {
		return maxPrev.Add(time.Millisecond)
	}
	return now
}

func NextUpdatedAtISO(prevISO string) string {
	if prevISO != "" {
		if t, err := time.Parse(time.RFC3339Nano, prevISO); err == nil {
			return FormatISOTime(NextMonotonicTime(t))
		}
	}
	return FormatISOTime(NextMonotonicTime())
}

func floatPtr(v float64) *float64 { return &v }
func strPtr(v string) *string     { return &v }
func intPtr(v int) *int           { return &v }

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func joinNonEmptyLines(lines ...string) string {
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		if strings.TrimSpace(l) != "" {
			out = append(out, l)
		}
	}
	return strings.Join(out, "\n")
}

func fmtScore(v *float64) string {
	if v == nil {
		return "待确认"
	}
	return fmt.Sprintf("%g", *v)
}
