package exports

import (
	"math"
	"regexp"
	"strconv"
	"strings"
)

var (
	reTikzArc       = regexp.MustCompile(`\barc\s*\(`)
	reTikzNode      = regexp.MustCompile(`\\node\b|\bnode\s*(?:\[|\(|\{)`)
	reTikzFill      = regexp.MustCompile(`\\fill(?:draw)?\b`)
	reTikzCycle     = regexp.MustCompile(`--\s*cycle\b`)
	reTikzDownscale = regexp.MustCompile(`(?i)(?:x|y)?scale\s*=\s*0?\.\d+`)
	reTikzCoord     = regexp.MustCompile(`\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)`)
)

// InspectTikZQualityIssue checks TikZ source for unclosed environments, unlabeled pie charts,
// CJK/circled numerals inside inline math mode (using a character-level $/\(...\) state machine),
// and unnormalized physical coordinates > 100cm (excluding node text labels).
func InspectTikZQualityIssue(tikz string) string {
	trimmed := strings.TrimSpace(tikz)
	if trimmed == "" {
		return ""
	}
	clean := stripTikZComments(trimmed)
	if strings.Contains(clean, `\begin{tikzpicture}`) && !strings.Contains(clean, `\end{tikzpicture}`) {
		return `矢量 TikZ 结构不完整（缺少 \end{tikzpicture}），建议重绘或改用高清原图导出`
	}
	arcCount := len(reTikzArc.FindAllString(clean, -1))
	if arcCount >= 2 && reTikzFill.MatchString(clean) && reTikzCycle.MatchString(clean) && !reTikzNode.MatchString(clean) {
		return "矢量 TikZ 扇形图缺少组别/百分比文字标签，建议核对或改用高清原图导出"
	}
	if hasChineseOrCircledInTikZMath(clean) {
		return "矢量 TikZ 数学模式内包含中文或带圈数字，XeLaTeX 导出可能缺字"
	}
	if !reTikzDownscale.MatchString(clean) {
		geomOnly := stripTikZNodeLabelBraces(clean)
		for _, m := range reTikzCoord.FindAllStringSubmatch(geomOnly, -1) {
			x, err1 := strconv.ParseFloat(m[1], 64)
			y, err2 := strconv.ParseFloat(m[2], 64)
			if (err1 == nil && !math.IsNaN(x) && math.Abs(x) > 100) ||
				(err2 == nil && !math.IsNaN(y) && math.Abs(y) > 100) {
				return "矢量 TikZ 包含未归一化超大坐标，存在 XeLaTeX 编译尺寸溢出风险"
			}
		}
	}
	return ""
}

func stripTikZComments(src string) string {
	lines := strings.Split(strings.ReplaceAll(src, "\r\n", "\n"), "\n")
	for idx, line := range lines {
		for i := 0; i < len(line); {
			if line[i] == '\\' {
				i += 2
				continue
			}
			if line[i] == '%' {
				lines[idx] = line[:i]
				break
			}
			i++
		}
	}
	return strings.Join(lines, "\n")
}

func containsTikZForbiddenMathRune(s string) bool {
	for _, r := range s {
		if (r >= 0x2460 && r <= 0x2473) || (r >= 0x4e00 && r <= 0x9fff) {
			return true
		}
	}
	return false
}

func hasChineseOrCircledInTikZMath(clean string) bool {
	braceDepth := 0
	inMath := "" // "" | "dollar" | "paren"
	mathStartDepth := 0
	var mathBuf strings.Builder

	for i := 0; i < len(clean); {
		ch := clean[i]
		if ch == '\\' {
			if i+1 < len(clean) {
				nxt := clean[i+1]
				if nxt == '(' && inMath == "" {
					inMath = "paren"
					mathStartDepth = braceDepth
					mathBuf.Reset()
					i += 2
					continue
				}
				if nxt == ')' && inMath == "paren" {
					if containsTikZForbiddenMathRune(mathBuf.String()) {
						return true
					}
					inMath = ""
					mathBuf.Reset()
					i += 2
					continue
				}
				if inMath != "" {
					mathBuf.WriteByte(ch)
					mathBuf.WriteByte(nxt)
				}
				i += 2
				continue
			}
			i++
			continue
		}
		if ch == '{' {
			braceDepth++
			if inMath != "" {
				mathBuf.WriteByte(ch)
			}
			i++
			continue
		}
		if ch == '}' {
			if inMath != "" && braceDepth == mathStartDepth {
				inMath = ""
				mathBuf.Reset()
			}
			if braceDepth > 0 {
				braceDepth--
			}
			if inMath != "" {
				mathBuf.WriteByte(ch)
			}
			i++
			continue
		}
		if ch == ';' || ch == '\n' {
			inMath = ""
			mathBuf.Reset()
			i++
			continue
		}
		if ch == '$' {
			isDouble := i+1 < len(clean) && clean[i+1] == '$'
			if inMath == "" {
				inMath = "dollar"
				mathStartDepth = braceDepth
				mathBuf.Reset()
			} else if inMath == "dollar" {
				if containsTikZForbiddenMathRune(mathBuf.String()) {
					return true
				}
				inMath = ""
				mathBuf.Reset()
			}
			if isDouble {
				i += 2
			} else {
				i++
			}
			continue
		}
		if inMath != "" {
			mathBuf.WriteByte(ch)
		}
		i++
	}
	return false
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func stripTikZNodeLabelBraces(clean string) string {
	var out strings.Builder
	out.Grow(len(clean))
	n := len(clean)
	for i := 0; i < n; {
		matched := 0
		if strings.HasPrefix(clean[i:], `\node`) && (i+5 >= n || !isASCIIAlpha(clean[i+5])) {
			matched = 5
		} else if strings.HasPrefix(clean[i:], "node") &&
			(i+4 >= n || !isASCIIAlpha(clean[i+4])) &&
			(i == 0 || (!isASCIIAlpha(clean[i-1]) && clean[i-1] != '\\')) {
			matched = 4
		}
		if matched == 0 {
			out.WriteByte(clean[i])
			i++
			continue
		}
		out.WriteString(clean[i : i+matched])
		i += matched
		for i < n {
			ch := clean[i]
			if ch == ';' {
				break
			}
			if ch == '{' {
				depth := 0
				for i < n {
					if clean[i] == '\\' && i+1 < n {
						i += 2
						continue
					}
					if clean[i] == '{' {
						depth++
					} else if clean[i] == '}' {
						depth--
						if depth <= 0 {
							i++
							break
						}
					}
					i++
				}
				out.WriteString("{}")
				break
			}
			if ch == '[' {
				depth := 0
				start := i
				for i < n {
					if clean[i] == '\\' && i+1 < n {
						i += 2
						continue
					}
					if clean[i] == '[' {
						depth++
					} else if clean[i] == ']' {
						depth--
						if depth <= 0 {
							i++
							break
						}
					}
					i++
				}
				out.WriteString(clean[start:i])
				continue
			}
			out.WriteByte(ch)
			i++
		}
	}
	return out.String()
}
