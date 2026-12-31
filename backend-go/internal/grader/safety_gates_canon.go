package grader

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

const UnverifiedGeometryAnchorTag = "[几何定锚未经数值沙箱验证]"

var (
	rePlanarGeometryCue = regexp.MustCompile(
		`(?:如图|△|\\triangle|\\Delta|\\odot|⊙|圆|直径|半径|弦|弧|切线|圆心|圆周角|垂径|平行四边形|矩形|菱形|正方形|梯形|全等|\\cong|≌|相似|\\sim|∽|角平分线|中垂线|垂直平分线)`,
	)
	reInequalityOrSystem = regexp.MustCompile(
		`(?i)(?:\\(?:le|leq|leqslant|ge|geq|geqslant|ne|neq|lt|gt|approx|equiv|begin)\b|\\\\|<=|>=|!=|[<>≤≥≠≈])`,
	)
	reMultiRootSplit = regexp.MustCompile(
		`(?i)(?:\\text\{\s*(?:或|or)\s*\}|\\mathrm\{\s*or\s*\}|\\lor\b|\s+or\s+|或)`,
	)
	reAndAssignSplit = regexp.MustCompile(
		`(?i)(?:[,，;；]|\\quad\b|\\qquad\b|\s+(?:和|与|且|and)\s+)`,
	)
	reIndexedVarLHS = regexp.MustCompile(`^([A-Za-z\p{Greek}]+)(?:_\{?\d+\}?|\d+)?$`)
	rePlusMinusExpr = regexp.MustCompile(`^(?:\\pm|±)\s*(.+)$`)
	reMidVarLeak    = regexp.MustCompile(`\s+[A-Za-z\\][A-Za-z0-9_{}]*\s*$`)
	reSimpleParenID = regexp.MustCompile(`\(([A-Za-z0-9°]+)\)`)
)

// IsPlanarGeometryStem detects planar geometry problems that benefit from 2D coordinate numerical witness verification.
func IsPlanarGeometryStem(stem string) bool {
	return rePlanarGeometryCue.MatchString(stem)
}

type canonAnswerParts struct {
	LHS      string
	Value    string
	HasEqual bool
}

func stripOuterMathDelims(raw string) string {
	s := strings.TrimSpace(StripNul(raw))
	for _, pair := range [][2]string{{"$$", "$$"}, {"$", "$"}, {"\\(", "\\)"}, {"\\[", "\\]"}} {
		if len(s) >= len(pair[0])+len(pair[1]) && strings.HasPrefix(s, pair[0]) && strings.HasSuffix(s, pair[1]) {
			s = strings.TrimSpace(s[len(pair[0]) : len(s)-len(pair[1])])
		}
	}
	return s
}

func normalizeUndirectedSegments(s string) string {
	var vecs []string
	protected := reDirectedVec.ReplaceAllStringFunc(s, func(m string) string {
		idx := len(vecs)
		vecs = append(vecs, m)
		return fmt.Sprintf("__VEC%d__", idx)
	})
	normed := reUpperSegPair.ReplaceAllStringFunc(protected, func(seg string) string {
		if len(seg) == 2 && seg[0] > seg[1] {
			return string([]byte{seg[1], seg[0]})
		}
		return seg
	})
	for i, v := range vecs {
		normed = strings.ReplaceAll(normed, fmt.Sprintf("__VEC%d__", i), v)
	}
	return normed
}

func canonMathExpr(raw string) string {
	s := norm.NFKC.String(stripOuterMathDelims(raw))
	s = strings.TrimRight(strings.TrimSpace(s), "。.，,；;")
	s = reLatexTextWrap.ReplaceAllString(s, "$1")
	s = reLatexLeftRight.ReplaceAllString(s, "")
	s = strings.NewReplacer(
		"\\triangle", "△", "\\Delta", "△",
		"\\cong", "≌", "≅", "≌",
		"\\sim", "∽", "∼", "∽",
		"\\angle", "∠",
		"\\times", "*", "×", "*", "\\cdot", "*",
		"\\div", "/", "÷", "/", "：", ":",
		"−", "-", "（", "(", "）", ")",
		"\\pm", "±",
	).Replace(s)
	s = reDegreeVariants.ReplaceAllString(s, "°")
	for iter := 0; iter < 4 && reLatexFrac.MatchString(s); iter++ {
		s = reLatexFrac.ReplaceAllString(s, "($1)/($2)")
	}
	for iter := 0; iter < 4 && reLatexSqrt.MatchString(s); iter++ {
		s = reLatexSqrt.ReplaceAllString(s, "sqrt($1)")
	}
	s = normalizeUndirectedSegments(s)
	s = strings.Join(strings.Fields(s), "")
	for len(s) >= 3 && s[0] == '(' && s[len(s)-1] == ')' {
		depth := 0
		balanced := true
		for i := 0; i < len(s)-1; i++ {
			switch s[i] {
			case '(':
				depth++
			case ')':
				depth--
				if depth == 0 {
					balanced = false
				}
			case ',', ';':
				if depth == 1 {
					balanced = false
				}
			}
			if !balanced {
				break
			}
		}
		if !balanced || depth != 1 {
			break
		}
		s = s[1 : len(s)-1]
	}
	s = reSimpleParenID.ReplaceAllString(s, "$1")
	return s
}

func expandPlusMinusValues(rhs string) ([]string, bool) {
	m := rePlusMinusExpr.FindStringSubmatch(strings.TrimSpace(stripOuterMathDelims(rhs)))
	if len(m) < 2 {
		return nil, false
	}
	base := canonMathExpr(m[1])
	if base == "" {
		return nil, false
	}
	neg := "-" + base
	if strings.HasPrefix(base, "-") {
		neg = base[1:]
	}
	out := []string{neg, base}
	sort.Strings(out)
	return out, true
}

func tryParseMultiRootAnswer(cleaned string) (canonAnswerParts, bool) {
	// 1. Check simple "x = \pm 2" or "\pm 2"
	if strings.Count(cleaned, "=") == 1 {
		idx := strings.IndexByte(cleaned, '=')
		lhsRaw, rhsRaw := strings.TrimSpace(cleaned[:idx]), strings.TrimSpace(cleaned[idx+1:])
		if roots, ok := expandPlusMinusValues(rhsRaw); ok {
			baseVar := canonMathExpr(lhsRaw)
			if m := reIndexedVarLHS.FindStringSubmatch(baseVar); len(m) == 2 {
				baseVar = m[1]
			}
			return canonAnswerParts{LHS: baseVar, Value: strings.Join(roots, "|or|"), HasEqual: baseVar != ""}, true
		}
	} else if !strings.Contains(cleaned, "=") {
		if roots, ok := expandPlusMinusValues(cleaned); ok {
			return canonAnswerParts{Value: strings.Join(roots, "|or|")}, true
		}
	}

	// 2. Disjunctions with "或" / "\lor" / "or", OR indexed root lists like "x_1 = 2, x_2 = -3" / "x_1 = 2 \quad x_2 = -3"
	var branches []string
	isDisj := reMultiRootSplit.MatchString(cleaned)
	if isDisj {
		branches = reMultiRootSplit.Split(cleaned, -1)
	} else if strings.Count(cleaned, "=") >= 2 {
		branches = reAndAssignSplit.Split(cleaned, -1)
		if len(branches) < 2 {
			// Also handle plain space-separated indexed roots: "x_1=2 x_2=-3"
			fields := strings.Fields(cleaned)
			if len(fields) >= 2 {
				allEq := true
				for _, f := range fields {
					if strings.Count(f, "=") != 1 {
						allEq = false
						break
					}
				}
				if allEq {
					branches = fields
				}
			}
		}
	}
	if len(branches) < 2 {
		return canonAnswerParts{}, false
	}

	var baseVar string
	var roots []string
	for i, br := range branches {
		b := strings.TrimSpace(stripOuterMathDelims(br))
		if b == "" {
			return canonAnswerParts{}, false
		}
		if strings.Count(b, "=") == 1 {
			eqIdx := strings.IndexByte(b, '=')
			lhs := canonMathExpr(b[:eqIdx])
			rhs := strings.TrimSpace(b[eqIdx+1:])
			if lhs == "" || rhs == "" {
				return canonAnswerParts{}, false
			}
			m := reIndexedVarLHS.FindStringSubmatch(lhs)
			if len(m) != 2 {
				return canonAnswerParts{}, false
			}
			// Without explicit "或", require indexed root notation (x_1, x_2) or identical variable name so "m=1, n=0" is NOT treated as single-variable roots!
			if baseVar == "" {
				baseVar = m[1]
			} else if baseVar != m[1] {
				return canonAnswerParts{}, false
			}
			if pm, ok := expandPlusMinusValues(rhs); ok {
				roots = append(roots, pm...)
			} else {
				roots = append(roots, canonMathExpr(rhs))
			}
		} else if isDisj && i > 0 && !strings.Contains(b, "=") {
			if pm, ok := expandPlusMinusValues(b); ok {
				roots = append(roots, pm...)
			} else {
				roots = append(roots, canonMathExpr(b))
			}
		} else {
			return canonAnswerParts{}, false
		}
	}
	if len(roots) < 2 {
		return canonAnswerParts{}, false
	}
	sort.Strings(roots)
	uniq := roots[:0]
	for _, r := range roots {
		if r == "" {
			return canonAnswerParts{}, false
		}
		if len(uniq) == 0 || uniq[len(uniq)-1] != r {
			uniq = append(uniq, r)
		}
	}
	return canonAnswerParts{LHS: baseVar, Value: strings.Join(uniq, "|or|"), HasEqual: baseVar != ""}, true
}

func parseCanonAnswer(raw string) canonAnswerParts {
	cleaned := stripOuterMathDelims(raw)
	if cleaned == "" || blankReading(cleaned) {
		return canonAnswerParts{}
	}
	// Relational proofs (\triangle GAC \cong \triangle GDP) and inequalities/systems (\ge, \begin{cases}, \\) stay whole.
	if strings.Contains(cleaned, "\\cong") || strings.Contains(cleaned, "≌") ||
		strings.Contains(cleaned, "≅") || strings.Contains(cleaned, "\\sim") || strings.Contains(cleaned, "∽") ||
		reInequalityOrSystem.MatchString(cleaned) {
		return canonAnswerParts{Value: canonMathExpr(cleaned)}
	}
	// Multi-root equations ("x=2 \text{ 或 } x=-3", "x_1=2, x_2=-3", "x=\pm 2") preserve the sorted root set.
	if mr, ok := tryParseMultiRootAnswer(cleaned); ok {
		return mr
	}
	// Single-variable or genuine chained equality ("CE/DG = CD/AD = k", "\angle AGC = 70^\circ"):
	// forbid multi-assignment separators/conjunctions and verify intermediate "=" segments don't leak a second LHS variable.
	if !strings.ContainsAny(cleaned, ",，;；") &&
		!reMultiRootSplit.MatchString(cleaned) &&
		!reAndAssignSplit.MatchString(cleaned) &&
		strings.Contains(cleaned, "=") {
		segs := strings.Split(cleaned, "=")
		validChain := len(segs) >= 2
		for i := 1; i < len(segs)-1 && validChain; i++ {
			mid := strings.TrimSpace(segs[i])
			if mid == "" || reMidVarLeak.MatchString(mid) {
				validChain = false
			}
		}
		if validChain {
			lhsRaw := strings.TrimSpace(segs[0])
			rhsRaw := strings.TrimSpace(segs[len(segs)-1])
			if lhsRaw != "" && rhsRaw != "" {
				return canonAnswerParts{LHS: canonMathExpr(lhsRaw), Value: canonMathExpr(rhsRaw), HasEqual: true}
			}
		}
	}
	return canonAnswerParts{Value: canonMathExpr(cleaned)}
}

// CanonConsensusKey produces a batch-wide equivalence key for non-blank final answers.
func CanonConsensusKey(raw string) string {
	p := parseCanonAnswer(raw)
	return p.Value
}

// CanonValueEqual checks whether student and standard final answers represent the same canonical value.
func CanonValueEqual(studentRaw, stdRaw string) bool {
	stu := parseCanonAnswer(studentRaw)
	std := parseCanonAnswer(stdRaw)
	if stu.Value == "" || std.Value == "" {
		return false
	}
	if std.HasEqual && stu.HasEqual && std.LHS != "" && stu.LHS != "" && std.LHS != stu.LHS {
		return false
	}
	if stu.Value == std.Value {
		return true
	}
	if nf, ok1 := parseSimpleNumber(stu.Value); ok1 {
		if sf, ok2 := parseSimpleNumber(std.Value); ok2 {
			return math.Abs(nf-sf) <= 1e-6
		}
	}
	return false
}

func parseSimpleNumber(s string) (float64, bool) {
	t := strings.TrimSuffix(strings.TrimSpace(s), "°")
	if t == "" {
		return 0, false
	}
	if num, den, ok := strings.Cut(t, "/"); ok {
		a, err1 := strconv.ParseFloat(num, 64)
		b, err2 := strconv.ParseFloat(den, 64)
		if err1 == nil && err2 == nil && math.Abs(b) > 1e-12 {
			return a / b, true
		}
	}
	v, err := strconv.ParseFloat(t, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, false
	}
	return v, true
}

func isSingleChoiceAnswer(raw string) bool {
	s := norm.NFKC.String(stripOuterMathDelims(raw))
	s = reLatexTextWrap.ReplaceAllString(s, "$1")
	s = strings.ToUpper(strings.TrimSpace(s))
	s = strings.NewReplacer(
		"$", "", " ", "", "\t", "", "\n", "",
		",", "", "，", "", "、", "", ";", "", "；", "",
		".", "", "．", "", "(", "", ")", "", "（", "", "）", "",
	).Replace(s)
	if s == "" {
		return false
	}
	seen := make(map[rune]bool, 4)
	for _, r := range s {
		if r < 'A' || r > 'H' {
			return false
		}
		seen[r] = true
	}
	return len(seen) == 1
}
