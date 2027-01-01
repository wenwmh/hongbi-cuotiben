package grader

import (
	"math"
	"sort"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

func evalSimpleAdditiveNumber(raw string) (float64, bool) {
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
