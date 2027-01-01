package grader

import (
	"math"
	"math/big"
	"sort"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

func stripBalancedOuterParens(raw string) string {
	t := strings.TrimSpace(raw)
	for len(t) >= 2 && t[0] == '(' && t[len(t)-1] == ')' {
		inner := t[1 : len(t)-1]
		depth := 0
		valid := true
		for i := 0; i < len(inner); i++ {
			if inner[i] == '(' {
				depth++
			} else if inner[i] == ')' {
				depth--
				if depth < 0 {
					valid = false
					break
				}
			}
		}
		if !valid || depth != 0 {
			break
		}
		t = strings.TrimSpace(inner)
	}
	return t
}

func evalSimpleAdditiveRat(raw string) (*big.Rat, bool) {
	t := stripBalancedOuterParens(raw)
	if t == "" || len(t) > 64 || strings.ContainsAny(t, "eE°") {
		return nil, false
	}
	for i := 0; i < len(t); i++ {
		c := t[i]
		if !((c >= '0' && c <= '9') || c == '.' || c == '+' || c == '-' || c == '/' || c == '(' || c == ')') {
			return nil, false
		}
	}
	depth := 0
	for i := len(t) - 1; i > 0; i-- {
		switch t[i] {
		case ')':
			depth++
		case '(':
			depth--
		case '+', '-':
			if depth != 0 {
				continue
			}
			prev := t[i-1]
			if prev == '+' || prev == '-' || prev == '/' || prev == '(' {
				continue
			}
			a, ok1 := evalSimpleAdditiveRat(t[:i])
			b, ok2 := evalSimpleAdditiveRat(t[i+1:])
			if !ok1 || !ok2 {
				return nil, false
			}
			if t[i] == '+' {
				return new(big.Rat).Add(a, b), true
			}
			return new(big.Rat).Sub(a, b), true
		}
	}
	if depth != 0 {
		return nil, false
	}
	if strings.HasPrefix(t, "-(") && strings.HasSuffix(t, ")") {
		inner, ok := evalSimpleAdditiveRat(t[1:])
		if !ok {
			return nil, false
		}
		return new(big.Rat).Neg(inner), true
	}
	if strings.Contains(t, "/") {
		return parseSimpleRat(t)
	}
	r, ok := new(big.Rat).SetString(t)
	if !ok {
		return nil, false
	}
	return r, true
}

func parseSimpleRat(raw string) (*big.Rat, bool) {
	t := stripBalancedOuterParens(raw)
	if t == "" || len(t) > 64 || strings.ContainsAny(t, "eE°") {
		return nil, false
	}
	depth := 0
	slashIdx := -1
	slashCount := 0
	for i := 0; i < len(t); i++ {
		switch t[i] {
		case '(':
			depth++
		case ')':
			depth--
			if depth < 0 {
				return nil, false
			}
		case '/':
			if depth == 0 {
				slashIdx = i
				slashCount++
			}
		}
	}
	if depth != 0 || slashCount != 1 || slashIdx <= 0 || slashIdx >= len(t)-1 {
		return nil, false
	}
	numTrim := strings.TrimSpace(t[:slashIdx])
	denTrim := strings.TrimSpace(t[slashIdx+1:])
	sign := int64(1)
	if strings.HasPrefix(numTrim, "-(") {
		sign = -1
		numTrim = numTrim[1:]
	}
	a, ok1 := evalSimpleAdditiveRat(numTrim)
	b, ok2 := evalSimpleAdditiveRat(denTrim)
	if !ok1 || !ok2 || b.Sign() == 0 {
		return nil, false
	}
	q := new(big.Rat).Quo(a, b)
	if sign < 0 {
		q.Neg(q)
	}
	return q, true
}

func singleRootEqual(a, b string) bool {
	if a == b {
		return true
	}
	if af, ok1 := parseSimpleNumber(a); ok1 {
		if bf, ok2 := parseSimpleNumber(b); ok2 {
			return math.Abs(af-bf) <= 1e-6
		}
	}
	return false
}

func multiRootSetsEqual(a, b string) bool {
	partsA := strings.Split(a, "|or|")
	partsB := strings.Split(b, "|or|")
	if len(partsA) < 2 || len(partsA) != len(partsB) {
		return false
	}
	used := make([]bool, len(partsB))
	for _, pa := range partsA {
		matched := false
		for j, pb := range partsB {
			if !used[j] && singleRootEqual(pa, pb) {
				used[j] = true
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func evalSimpleAdditiveNumber(raw string) (float64, bool) {
	t := stripBalancedOuterParens(raw)
	if t == "" {
		return 0, false
	}
	if v, err := strconv.ParseFloat(t, 64); err == nil && !math.IsNaN(v) && !math.IsInf(v, 0) {
		return v, true
	}
	// Support simple A+B / A-B numerators from expanded quadratic roots like "(1+3)".
	for i := len(t) - 1; i > 0; i-- {
		if (t[i] == '+' || t[i] == '-') && t[i-1] != 'e' && t[i-1] != 'E' {
			a, ok1 := evalSimpleAdditiveNumber(t[:i])
			b, err2 := strconv.ParseFloat(t[i+1:], 64)
			if ok1 && err2 == nil && !math.IsNaN(b) && !math.IsInf(b, 0) {
				if t[i] == '+' {
					return a + b, true
				}
				return a - b, true
			}
		}
	}
	return 0, false
}

func parseSimpleNumber(s string) (float64, bool) {
	t := strings.TrimSuffix(strings.TrimSpace(s), "°")
	if t == "" {
		return 0, false
	}
	if num, den, ok := strings.Cut(t, "/"); ok && !strings.Contains(den, "/") {
		sign := 1.0
		numTrim := strings.TrimSpace(num)
		if strings.HasPrefix(numTrim, "-(") {
			sign = -1.0
			numTrim = numTrim[1:]
		}
		a, ok1 := evalSimpleAdditiveNumber(numTrim)
		b, ok2 := evalSimpleAdditiveNumber(den)
		if ok1 && ok2 && math.Abs(b) > 1e-12 {
			return sign * a / b, true
		}
	}
	return evalSimpleAdditiveNumber(t)
}

func canonChoiceLetters(raw string) (string, bool) {
	s := norm.NFKC.String(stripOuterMathDelims(raw))
	s = reLatexTextWrap.ReplaceAllString(s, "$1")
	s = strings.ToUpper(strings.TrimSpace(s))
	s = reOptPrefix.ReplaceAllString(s, "")
	s = strings.NewReplacer(
		"$", "", " ", "", "\t", "", "\n", "", "\r", "",
		",", "", "，", "", "、", "", ";", "", "；", "",
		".", "", "．", "", "/", "", "+", "",
		"(", "", ")", "", "（", "", "）", "", "[", "", "]", "",
	).Replace(s)
	if s == "" {
		return "", false
	}
	seen := make(map[byte]bool, 8)
	var letters []byte
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch < 'A' || ch > 'H' {
			return "", false
		}
		if !seen[ch] {
			seen[ch] = true
			letters = append(letters, ch)
		}
	}
	sort.Slice(letters, func(i, j int) bool { return letters[i] < letters[j] })
	return string(letters), len(letters) > 0
}

func isSingleChoiceAnswer(raw string) bool {
	letters, ok := canonChoiceLetters(raw)
	return ok && len(letters) == 1
}
