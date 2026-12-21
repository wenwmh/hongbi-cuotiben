package extract

import (
	"errors"
	"regexp"
	"strings"
)

const ommlNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/math"

type ommlNode struct {
	tag      string
	attrs    map[string]string
	children []*ommlNode
	text     strings.Builder
}

var (
	ommlUnicodeMap = map[rune]string{
		'×': `\times `, '÷': `\div `, '·': `\cdot `, '⋅': `\cdot `,
		'±': `\pm `, '∓': `\mp `, '≤': `\le `, '⩽': `\le `,
		'≥': `\ge `, '⩾': `\ge `, '≠': `\ne `, '≈': `\approx `,
		'≡': `\equiv `, '∝': `\propto `, '∞': `\infty `, '°': `^\circ `,
		'′': "'", '″': "''", '−': "-", '＋': "+", '＝': "=", '＜': "<", '＞': ">",
		'∠': `\angle `, '⊥': `\perp `, '∥': `\parallel `, '≌': `\cong `, '≅': `\cong `,
		'∽': `\sim `, '∼': `\sim `, '△': `\triangle `, '∵': `\because `, '∴': `\therefore `,
		'⊙': `\odot `, '∈': `\in `, '∉': `\notin `, '⊂': `\subset `, '⊃': `\supset `,
		'⊆': `\subseteq `, '⊇': `\supseteq `, '∪': `\cup `, '∩': `\cap `, '∅': `\emptyset `,
		'∀': `\forall `, '∃': `\exists `, '→': `\to `, '←': `\leftarrow `,
		'↔': `\leftrightarrow `, '⇒': `\Rightarrow `, '⇐': `\Leftarrow `, '⇔': `\Leftrightarrow `,
		'ℝ': `\mathbb{R}`, 'ℤ': `\mathbb{Z}`, 'ℕ': `\mathbb{N}`, 'ℚ': `\mathbb{Q}`, 'ℂ': `\mathbb{C}`,
		'α': `\alpha `, 'β': `\beta `, 'γ': `\gamma `, 'δ': `\delta `, 'ε': `\varepsilon `, 'ϵ': `\varepsilon `,
		'ζ': `\zeta `, 'η': `\eta `, 'θ': `\theta `, 'ι': `\iota `, 'κ': `\kappa `, 'λ': `\lambda `,
		'μ': `\mu `, 'ν': `\nu `, 'ξ': `\xi `, 'π': `\pi `, 'ρ': `\rho `, 'σ': `\sigma `,
		'τ': `\tau `, 'υ': `\upsilon `, 'φ': `\varphi `, 'ϕ': `\varphi `, 'χ': `\chi `, 'ψ': `\psi `, 'ω': `\omega `,
		'Γ': `\Gamma `, 'Δ': `\Delta `, 'Θ': `\Theta `, 'Λ': `\Lambda `, 'Ξ': `\Xi `, 'Π': `\Pi `,
		'Σ': `\Sigma `, 'Φ': `\Phi `, 'Ψ': `\Psi `, 'Ω': `\Omega `, '∂': `\partial `, '∇': `\nabla `,
	}
	ommlNaryMap = map[string]string{
		"∑": `\sum`, "∏": `\prod`, "∐": `\coprod`, "∫": `\int`,
		"∬": `\iint`, "∭": `\iiint`, "∮": `\oint`, "⋃": `\bigcup`,
		"⋂": `\bigcap`, "⋁": `\bigvee`, "⋀": `\bigwedge`,
	}
	ommlAccentMap = map[string]string{
		"\u0302": `\hat`, "^": `\hat`, "ˆ": `\hat`,
		"\u20d7": `\vec`, "→": `\vec`,
		"\u0303": `\tilde`, "~": `\tilde`, "˜": `\tilde`,
		"\u0304": `\bar`, "\u0305": `\bar`, "¯": `\bar`, "-": `\bar`,
		"\u0307": `\dot`, "˙": `\dot`, ".": `\dot`,
		"\u0308": `\ddot`, "¨": `\ddot`,
		"\u030c": `\check`, "ˇ": `\check`,
		"\u0301": `\acute`, "´": `\acute`,
		"\u0300": `\grave`, "`": `\grave`,
		"\u0306": `\breve`, "˘": `\breve`,
	}
	ommlKnownFuncs = map[string]struct{}{
		"sin": {}, "cos": {}, "tan": {}, "cot": {}, "sec": {}, "csc": {},
		"arcsin": {}, "arccos": {}, "arctan": {}, "sinh": {}, "cosh": {}, "tanh": {},
		"log": {}, "ln": {}, "lg": {}, "lim": {}, "max": {}, "min": {}, "exp": {},
		"det": {}, "gcd": {}, "sup": {}, "inf": {},
	}
	ommlDelimMap = map[string]string{
		"": ".", "(": "(", ")": ")", "[": "[", "]": "]",
		"{": `\{`, "}": `\}`, "|": "|", "‖": `\|`,
		"⟨": `\langle `, "⟩": `\rangle `, "⌈": `\lceil `, "⌉": `\rceil `,
		"⌊": `\lfloor `, "⌋": `\rfloor `,
	}
	ommlSkipProps = map[string]struct{}{
		"fPr": {}, "radPr": {}, "sSupPr": {}, "sSubPr": {}, "sSubSupPr": {}, "sPrePr": {},
		"dPr": {}, "naryPr": {}, "mPr": {}, "eqArrPr": {}, "barPr": {}, "accPr": {},
		"groupChrPr": {}, "limLowPr": {}, "limUppPr": {}, "funcPr": {}, "boxPr": {},
		"borderBoxPr": {}, "rPr": {}, "ctrlPr": {}, "oMathParaPr": {}, "argPr": {},
	}
	reSingleCmd   = regexp.MustCompile(`^\\[A-Za-z]+$`)
	reMultiSpaces = regexp.MustCompile(`[ \t]{2,}`)
	reSpaceBefore = regexp.MustCompile(`\s+([}\]),;:])`)
	reSpaceAfter  = regexp.MustCompile(`([(\[{])\s+`)
)

func ommlChild(n *ommlNode, tag string) *ommlNode {
	for _, ch := range n.children {
		if ch.tag == tag {
			return ch
		}
	}
	return nil
}

func ommlPropVal(n *ommlNode, prTag, propTag, def string) string {
	pr := ommlChild(n, prTag)
	if pr == nil {
		return def
	}
	prop := ommlChild(pr, propTag)
	if prop == nil {
		return def
	}
	if v, ok := prop.attrs["val"]; ok {
		return v
	}
	return def
}

func ommlNormalizeText(s string) string {
	var b strings.Builder
	for _, ch := range s {
		if rep, ok := ommlUnicodeMap[ch]; ok {
			b.WriteString(rep)
		} else {
			b.WriteRune(ch)
		}
	}
	return b.String()
}

func ommlFormatBase(base string) string {
	s := strings.TrimSpace(base)
	if s == "" {
		return "{}"
	}
	if len([]rune(s)) == 1 || (strings.HasPrefix(s, "{") && strings.HasSuffix(s, "}")) || reSingleCmd.MatchString(s) {
		return s
	}
	return "{" + s + "}"
}

func ommlCleanLatex(raw string) string {
	s := strings.TrimSpace(reMultiSpaces.ReplaceAllString(raw, " "))
	s = reSpaceBefore.ReplaceAllString(s, "$1")
	s = reSpaceAfter.ReplaceAllString(s, "$1")
	return strings.TrimSpace(s)
}

type ommlRenderState struct {
	remaining int
	err       error
}

func (s *ommlRenderState) emit(out string) string {
	if s.err != nil || out == "" {
		return ""
	}
	s.remaining -= len(out)
	if s.remaining < 0 {
		s.err = errors.New("docx OMML formula output budget exceeded")
		return ""
	}
	return out
}

func ommlRenderRoot(n *ommlNode) (string, error) {
	st := &ommlRenderState{remaining: DocxMaxFormulaBytes}
	raw := ommlToLatex(n, 0, st)
	if st.err != nil {
		return "", st.err
	}
	return ommlCleanLatex(raw), nil
}

func ommlChildLatex(n *ommlNode, tag string, depth int, st *ommlRenderState) string {
	if st.err != nil {
		return ""
	}
	if c := ommlChild(n, tag); c != nil {
		return ommlCleanLatex(ommlToLatex(c, depth+1, st))
	}
	return ""
}

func ommlToLatex(n *ommlNode, depth int, st *ommlRenderState) string {
	if n == nil || st.err != nil {
		return ""
	}
	if depth > DocxMaxXMLDepth {
		st.err = errors.New("docx OMML recursion depth exceeded")
		return ""
	}
	if _, skip := ommlSkipProps[n.tag]; skip {
		return ""
	}
	switch n.tag {
	case "t":
		return st.emit(ommlNormalizeText(n.text.String()))
	case "r":
		var b strings.Builder
		for _, ch := range n.children {
			if ch.tag == "t" {
				b.WriteString(ommlToLatex(ch, depth+1, st))
			}
		}
		if b.Len() == 0 && n.text.Len() > 0 {
			return st.emit(ommlNormalizeText(n.text.String()))
		}
		return b.String()
	case "f":
		num, den := ommlChildLatex(n, "num", depth, st), ommlChildLatex(n, "den", depth, st)
		switch ommlPropVal(n, "fPr", "type", "bar") {
		case "lin":
			return st.emit(num + "/" + den)
		case "noBar":
			return st.emit(`\binom{` + num + `}{` + den + `}`)
		default:
			return st.emit(`\frac{` + num + `}{` + den + `}`)
		}
	case "rad":
		deg, body := ommlChildLatex(n, "deg", depth, st), ommlChildLatex(n, "e", depth, st)
		degHide := ommlPropVal(n, "radPr", "degHide", "")
		if deg != "" && degHide != "1" && degHide != "true" && degHide != "on" {
			return st.emit(`\sqrt[` + deg + `]{` + body + `}`)
		}
		return st.emit(`\sqrt{` + body + `}`)
	case "sSup":
		return st.emit(ommlFormatBase(ommlChildLatex(n, "e", depth, st)) + "^{" + ommlChildLatex(n, "sup", depth, st) + "}")
	case "sSub":
		return st.emit(ommlFormatBase(ommlChildLatex(n, "e", depth, st)) + "_{" + ommlChildLatex(n, "sub", depth, st) + "}")
	case "sSubSup":
		out := ommlFormatBase(ommlChildLatex(n, "e", depth, st))
		if sub := ommlChildLatex(n, "sub", depth, st); sub != "" {
			out += "_{" + sub + "}"
		}
		if sup := ommlChildLatex(n, "sup", depth, st); sup != "" {
			out += "^{" + sup + "}"
		}
		return st.emit(out)
	case "sPre":
		prefix := "{}"
		if sub := ommlChildLatex(n, "sub", depth, st); sub != "" {
			prefix += "_{" + sub + "}"
		}
		if sup := ommlChildLatex(n, "sup", depth, st); sup != "" {
			prefix += "^{" + sup + "}"
		}
		return st.emit(prefix + ommlFormatBase(ommlChildLatex(n, "e", depth, st)))
	case "d":
		begRaw := ommlPropVal(n, "dPr", "begChr", "(")
		endRaw := ommlPropVal(n, "dPr", "endChr", ")")
		sepRaw := ommlPropVal(n, "dPr", "sepChr", "|")
		beg, ok := ommlDelimMap[begRaw]
		if !ok {
			beg = begRaw
		}
		end, ok := ommlDelimMap[endRaw]
		if !ok {
			end = endRaw
		}
		sep := ommlNormalizeText(sepRaw)
		var items []string
		for _, ch := range n.children {
			if ch.tag == "e" {
				items = append(items, ommlCleanLatex(ommlToLatex(ch, depth+1, st)))
			}
		}
		joiner := " "
		if sep != "" {
			joiner = " " + sep + " "
		}
		return st.emit(`\left` + beg + strings.Join(items, joiner) + `\right` + end)
	case "nary":
		chr := ommlPropVal(n, "naryPr", "chr", "∫")
		op, ok := ommlNaryMap[chr]
		if !ok {
			op = strings.TrimSpace(ommlNormalizeText(chr))
			if op == "" {
				op = `\int`
			}
		}
		if sub := ommlChildLatex(n, "sub", depth, st); sub != "" {
			op += "_{" + sub + "}"
		}
		if sup := ommlChildLatex(n, "sup", depth, st); sup != "" {
			op += "^{" + sup + "}"
		}
		if body := ommlChildLatex(n, "e", depth, st); body != "" {
			op += " " + body
		}
		return st.emit(op)
	case "m":
		var rows []string
		for _, mr := range n.children {
			if mr.tag != "mr" {
				continue
			}
			var cells []string
			for _, cell := range mr.children {
				if cell.tag == "e" {
					cells = append(cells, ommlCleanLatex(ommlToLatex(cell, depth+1, st)))
				}
			}
			rows = append(rows, strings.Join(cells, " & "))
		}
		return st.emit(`\begin{matrix}` + strings.Join(rows, ` \\ `) + `\end{matrix}`)
	case "eqArr":
		var rows []string
		for _, ch := range n.children {
			if ch.tag == "e" {
				rows = append(rows, ommlCleanLatex(ommlToLatex(ch, depth+1, st)))
			}
		}
		return st.emit(`\begin{aligned}` + strings.Join(rows, ` \\ `) + `\end{aligned}`)
	case "bar":
		cmd := `\overline`
		if ommlPropVal(n, "barPr", "pos", "top") == "bot" {
			cmd = `\underline`
		}
		return st.emit(cmd + "{" + ommlChildLatex(n, "e", depth, st) + "}")
	case "acc":
		chr := ommlPropVal(n, "accPr", "chr", "\u0302")
		cmd, ok := ommlAccentMap[chr]
		if !ok {
			cmd = `\hat`
		}
		return st.emit(cmd + "{" + ommlChildLatex(n, "e", depth, st) + "}")
	case "groupChr":
		cmd := `\underbrace`
		if ommlPropVal(n, "groupChrPr", "pos", "bot") == "top" {
			cmd = `\overbrace`
		}
		return st.emit(cmd + "{" + ommlChildLatex(n, "e", depth, st) + "}")
	case "limLow":
		base, lim := ommlChildLatex(n, "e", depth, st), ommlChildLatex(n, "lim", depth, st)
		if base == "lim" || base == `\lim` {
			return st.emit(`\lim_{` + lim + `}`)
		}
		if _, ok := ommlKnownFuncs[base]; ok {
			return st.emit(`\` + base + `_{` + lim + `}`)
		}
		return st.emit(`\underset{` + lim + `}{` + base + `}`)
	case "limUpp":
		return st.emit(`\overset{` + ommlChildLatex(n, "lim", depth, st) + `}{` + ommlChildLatex(n, "e", depth, st) + `}`)
	case "func":
		fname, body := ommlChildLatex(n, "fName", depth, st), ommlChildLatex(n, "e", depth, st)
		if _, ok := ommlKnownFuncs[fname]; ok {
			fname = `\` + fname
		}
		return st.emit(strings.TrimSpace(fname + " " + body))
	default:
		var b strings.Builder
		for _, ch := range n.children {
			b.WriteString(ommlToLatex(ch, depth+1, st))
			if st.err != nil {
				return ""
			}
		}
		return b.String()
	}
}
