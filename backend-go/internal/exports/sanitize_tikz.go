package exports

import (
	"strings"
)

var (
	tikzAllowedEnvs = map[string]struct{}{
		"tikzpicture": {},
		"scope":       {},
	}

	tikzForbiddenKeyPatterns = []string{
		"/.code", "/utils/", "/handlers/", "/.expand", "/.evaluated",
		"/.list", "/.add code", "/.prefix code", "/.append code",
	}

	// Strict allowlist covering M0-A emit_tikz.py + geometry/plot/math formatting commands.
	tikzAllowedCommands = map[string]struct{}{
		// TikZ / PGF drawing primitives
		"begin": {}, "end": {}, "draw": {}, "fill": {}, "filldraw": {}, "path": {},
		"clip": {}, "shade": {}, "shadedraw": {}, "coordinate": {}, "node": {}, "pic": {},
		"matrix": {}, "foreach": {}, "definecolor": {}, "colorlet": {}, "tikz": {}, "tikzset": {},
		"pgfmathsetmacro": {}, "pgfmathparse": {}, "useasboundingbox": {}, "plot": {},
		// Font, text, and spacing
		"tiny": {}, "scriptsize": {}, "footnotesize": {}, "small": {}, "normalsize": {},
		"large": {}, "Large": {}, "bfseries": {}, "itshape": {}, "normalfont": {},
		"textbf": {}, "textit": {}, "textrm": {}, "textsf": {}, "texttt": {}, "text": {},
		"mbox": {}, "ensuremath": {}, "textcolor": {}, "color": {},
		"textbackslash": {}, "textasciitilde": {}, "textasciicircum": {},
		"quad": {}, "qquad": {}, "enspace": {}, "thinspace": {}, "hspace": {}, "vspace": {},
		"strut": {}, "phantom": {}, "displaystyle": {}, "textstyle": {}, "scriptstyle": {},
		// Safe LaTeX math commands (superset of scene_ir.SAFE_LATEX_MATH_CMDS)
		"frac": {}, "dfrac": {}, "tfrac": {}, "binom": {}, "sqrt": {}, "circ": {}, "degree": {},
		"backslash": {}, "left": {}, "right": {}, "big": {}, "Big": {}, "bigg": {}, "Bigg": {},
		"alpha": {}, "beta": {}, "gamma": {}, "delta": {}, "epsilon": {}, "varepsilon": {},
		"zeta": {}, "eta": {}, "theta": {}, "vartheta": {}, "iota": {}, "kappa": {},
		"lambda": {}, "mu": {}, "nu": {}, "xi": {}, "pi": {}, "varpi": {}, "rho": {}, "varrho": {},
		"sigma": {}, "varsigma": {}, "tau": {}, "upsilon": {}, "phi": {}, "varphi": {},
		"chi": {}, "psi": {}, "omega": {},
		"Gamma": {}, "Delta": {}, "Theta": {}, "Lambda": {}, "Xi": {}, "Pi": {},
		"Sigma": {}, "Upsilon": {}, "Phi": {}, "Psi": {}, "Omega": {},
		"pm": {}, "mp": {}, "times": {}, "cdot": {}, "div": {}, "ast": {}, "star": {}, "bullet": {},
		"le": {}, "leq": {}, "ge": {}, "geq": {}, "ne": {}, "neq": {}, "approx": {}, "equiv": {},
		"sim": {}, "simeq": {}, "cong": {}, "propto": {}, "infty": {}, "mid": {},
		"sin": {}, "cos": {}, "tan": {}, "cot": {}, "sec": {}, "csc": {},
		"arcsin": {}, "arccos": {}, "arctan": {}, "sinh": {}, "cosh": {}, "tanh": {},
		"log": {}, "ln": {}, "lg": {}, "exp": {}, "lim": {}, "sup": {}, "inf": {}, "max": {}, "min": {},
		"angle": {}, "measuredangle": {}, "triangle": {}, "perp": {}, "parallel": {},
		"odot": {}, "oplus": {}, "otimes": {}, "bigcirc": {}, "square": {},
		"overline": {}, "underline": {}, "overrightarrow": {}, "overleftarrow": {},
		"vec": {}, "hat": {}, "widehat": {}, "bar": {}, "tilde": {}, "widetilde": {}, "dot": {}, "ddot": {},
		"mathrm": {}, "mathbf": {}, "mathit": {}, "mathcal": {}, "mathbb": {}, "mathsf": {}, "mathtt": {},
		"boldsymbol": {}, "bm": {},
		"in": {}, "notin": {}, "subset": {}, "subseteq": {}, "supset": {}, "supseteq": {},
		"cup": {}, "cap": {}, "setminus": {}, "emptyset": {}, "varnothing": {},
		"because": {}, "therefore": {}, "ldots": {}, "cdots": {}, "vdots": {}, "ddots": {}, "dots": {},
		"forall": {}, "exists": {}, "neg": {}, "land": {}, "lor": {},
		"rightarrow": {}, "leftarrow": {}, "leftrightarrow": {}, "Rightarrow": {}, "Leftarrow": {}, "Leftrightarrow": {},
		"to": {}, "mapsto": {}, "uparrow": {}, "downarrow": {}, "sum": {}, "prod": {}, "int": {}, "partial": {},
		"ell": {}, "prime": {},
	}
)

// SanitizeTikZBlock enforces strict structural closure (\begin{tikzpicture}...\end{tikzpicture},
// balanced braces, allowed envs only) AND a command allowlist over TikZ source.
// Returns "" on any violation so the planner falls back safely to SVG/raster without breaking XeLaTeX.
func SanitizeTikZBlock(raw string) string {
	trimmed := strings.TrimSpace(StripControlChars(raw))
	if trimmed == "" || strings.Contains(trimmed, "^^") {
		return ""
	}
	clean := strings.TrimSpace(stripTikZComments(trimmed))
	if !strings.HasPrefix(clean, `\begin{tikzpicture}`) || !strings.HasSuffix(clean, `\end{tikzpicture}`) {
		return ""
	}
	lower := strings.ToLower(clean)
	for _, pat := range tikzForbiddenKeyPatterns {
		if strings.Contains(lower, pat) {
			return ""
		}
	}

	n := len(clean)
	braceDepth := 0
	var envStack []string
	closedRootAt := -1

	for i := 0; i < n; {
		ch := clean[i]
		if ch == '\\' {
			if i+1 >= n {
				return ""
			}
			nxt := clean[i+1]
			if isTeXCmdChar(nxt) {
				j := i + 1
				for j < n && isTeXCmdChar(clean[j]) {
					j++
				}
				cmd := clean[i+1 : j]
				if strings.ContainsAny(cmd, "@_:") {
					return ""
				}
				if _, ok := tikzAllowedCommands[cmd]; !ok {
					return ""
				}
				if cmd == "begin" || cmd == "end" {
					envName, nextPos, ok := peekBracedEnv(clean, j)
					if !ok {
						return ""
					}
					if _, allowed := tikzAllowedEnvs[envName]; !allowed {
						return ""
					}
					if cmd == "begin" {
						if closedRootAt >= 0 {
							return ""
						}
						envStack = append(envStack, envName)
					} else {
						if len(envStack) == 0 || envStack[len(envStack)-1] != envName {
							return ""
						}
						envStack = envStack[:len(envStack)-1]
						if len(envStack) == 0 {
							closedRootAt = nextPos
						}
					}
					i = nextPos
					continue
				}
				i = j
				continue
			}
			// Escaped punctuation (e.g. \\, \%, \{, \}, \$, \_, \, , \;)
			i += 2
			continue
		}
		if closedRootAt >= 0 {
			// Trailing tokens after outer \end{tikzpicture} are forbidden
			return ""
		}
		if ch == '{' {
			braceDepth++
		} else if ch == '}' {
			braceDepth--
			if braceDepth < 0 {
				return ""
			}
		}
		i++
	}

	if braceDepth != 0 || len(envStack) != 0 || closedRootAt != n {
		return ""
	}
	return clean
}
