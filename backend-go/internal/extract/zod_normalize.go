package extract

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

const (
	maxZodRubricItems      = 30
	maxZodQuestionParts    = 20
	maxZodStructuredOpts   = 20
	maxZodKnowledgePoints  = 100
	maxZodDiagramSpecBytes = 32_000
)

var reZodValidID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func sanitizeSafeText(s string, maxRunes int) string {
	clean := strings.ReplaceAll(s, "\x00", "")
	r := []rune(clean)
	if len(r) > maxRunes {
		return string(r[:maxRunes])
	}
	return clean
}

func sanitizeSafeTrimmed(s string, maxRunes int) string {
	return sanitizeSafeText(strings.TrimSpace(s), maxRunes)
}

func clampZodScore(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	if v > 1000 {
		v = 1000
	}
	return math.Round(v*100) / 100
}

func parseAnyScore(v any) float64 {
	switch x := v.(type) {
	case float64:
		return clampZodScore(x)
	case int:
		return clampZodScore(float64(x))
	case int64:
		return clampZodScore(float64(x))
	case string:
		if f, err := strconv.ParseFloat(strings.TrimSpace(x), 64); err == nil {
			return clampZodScore(f)
		}
	}
	return 0
}

// normalizeRubric strict-normalizes rubric items to match packages/schema/src/index.ts
// rubricItem = z.strictObject({ id, step, points, rule }) and rubricList (max 30, unique id).
func normalizeRubric(raw []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, min(len(raw), maxZodRubricItems))
	seenIDs := make(map[string]struct{}, len(raw))
	for _, item := range raw {
		if len(out) >= maxZodRubricItems || item == nil {
			break
		}
		step := ""
		for _, k := range []string{"step", "description", "desc", "criteria", "text"} {
			if s, ok := item[k].(string); ok && strings.TrimSpace(s) != "" {
				step = sanitizeSafeTrimmed(s, 400)
				break
			}
		}
		if step == "" {
			continue
		}
		id, _ := item["id"].(string)
		id = strings.TrimSpace(id)
		if !reZodValidID.MatchString(id) {
			id = ""
		}
		if id == "" {
			for n := len(out) + 1; ; n++ {
				cand := fmt.Sprintf("step_%d", n)
				if _, dup := seenIDs[cand]; !dup {
					id = cand
					break
				}
			}
		} else if _, dup := seenIDs[id]; dup {
			for n := 2; ; n++ {
				cand := sanitizeSafeTrimmed(fmt.Sprintf("%s_%d", id, n), 128)
				if _, dup2 := seenIDs[cand]; !dup2 && reZodValidID.MatchString(cand) {
					id = cand
					break
				}
			}
		}
		seenIDs[id] = struct{}{}

		pts := parseAnyScore(item["points"])
		if pts == 0 {
			if _, hasPoints := item["points"]; !hasPoints {
				pts = parseAnyScore(item["score"])
			}
		}
		rule, _ := item["rule"].(string)
		rule = sanitizeSafeText(strings.TrimSpace(rule), 1000)

		out = append(out, map[string]any{
			"id":     id,
			"step":   step,
			"points": pts,
			"rule":   rule,
		})
	}
	return out
}

func normalizeRubricJSON(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 || string(raw) == "null" {
		return json.RawMessage("[]")
	}
	var items []map[string]any
	if err := json.Unmarshal(raw, &items); err != nil {
		return json.RawMessage("[]")
	}
	norm := normalizeRubric(items)
	b, err := json.Marshal(norm)
	if err != nil {
		return json.RawMessage("[]")
	}
	return b
}

func normalizeKnowledgePoints(raw []string) []string {
	out := make([]string, 0, min(len(raw), maxZodKnowledgePoints))
	seen := make(map[string]struct{}, len(raw))
	for _, s := range raw {
		if len(out) >= maxZodKnowledgePoints {
			break
		}
		clean := sanitizeSafeTrimmed(s, 200)
		if clean == "" {
			continue
		}
		if _, dup := seen[clean]; dup {
			continue
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}
	return out
}

func normalizeStructuredOptionItem(key, content string, svg, imgKey *string) (figures.StructuredOption, bool) {
	ok := figures.NormalizeOptionKey(key)
	if ok == "" {
		ok = sanitizeSafeTrimmed(key, 16)
	}
	ok = sanitizeSafeTrimmed(ok, 16)
	if ok == "" {
		return figures.StructuredOption{}, false
	}
	return figures.StructuredOption{
		Key:            ok,
		ContentLatex:   sanitizeSafeText(strings.TrimSpace(content), 20_000),
		FigureSvg:      svg,
		FigureImageKey: imgKey,
	}, true
}

func normalizeStructuredOptionsSlice(opts []figures.StructuredOption) []figures.StructuredOption {
	if len(opts) == 0 {
		return []figures.StructuredOption{}
	}
	out := make([]figures.StructuredOption, 0, min(len(opts), maxZodStructuredOpts))
	for _, o := range opts {
		if len(out) >= maxZodStructuredOpts {
			break
		}
		if norm, ok := normalizeStructuredOptionItem(o.Key, o.ContentLatex, o.FigureSvg, o.FigureImageKey); ok {
			out = append(out, norm)
		}
	}
	return out
}

func normalizeQuestionPartsSlice(parts []figures.QuestionPart) []figures.QuestionPart {
	if len(parts) == 0 {
		return []figures.QuestionPart{}
	}
	out := make([]figures.QuestionPart, 0, min(len(parts), maxZodQuestionParts))
	seenIDs := make(map[string]struct{}, len(parts))
	seenNos := make(map[string]struct{}, len(parts))
	for i, p := range parts {
		if len(out) >= maxZodQuestionParts {
			break
		}
		pid := strings.TrimSpace(p.ID)
		if !reZodValidID.MatchString(pid) {
			pid = ""
		}
		if pid == "" {
			for n := i + 1; ; n++ {
				cand := fmt.Sprintf("part_%d", n)
				if _, dup := seenIDs[cand]; !dup {
					pid = cand
					break
				}
			}
		} else if _, dup := seenIDs[pid]; dup {
			for n := 2; ; n++ {
				cand := sanitizeSafeTrimmed(fmt.Sprintf("%s_%d", pid, n), 128)
				if _, dup2 := seenIDs[cand]; !dup2 && reZodValidID.MatchString(cand) {
					pid = cand
					break
				}
			}
		}
		seenIDs[pid] = struct{}{}

		pNo := sanitizeSafeTrimmed(p.PartNo, 64)
		if pNo == "" {
			pNo = fmt.Sprintf("(%d)", len(out)+1)
		}
		normNo := NormalizeQuestionNo(pNo)
		if _, dup := seenNos[normNo]; dup {
			for suffix := 2; ; suffix++ {
				cand := sanitizeSafeTrimmed(fmt.Sprintf("%s-%d", pNo, suffix), 64)
				cn := NormalizeQuestionNo(cand)
				if _, dup2 := seenNos[cn]; !dup2 {
					pNo, normNo = cand, cn
					break
				}
			}
		}
		seenNos[normNo] = struct{}{}

		stem := sanitizeSafeText(strings.TrimSpace(p.StemLatex), 20_000)
		if stem == "" {
			stem = pNo
		}
		sOpts := normalizeStructuredOptionsSlice(p.StructuredOptions)
		out = append(out, figures.QuestionPart{
			FigureKind:        p.FigureKind,
			ID:                pid,
			PartNo:            pNo,
			Kind:              normalizeQuestionKind(p.Kind, len(sOpts)),
			MaxScore:          clampZodScore(p.MaxScore),
			StemLatex:         stem,
			StructuredOptions: sOpts,
			OptionLayout:      normalizeOptionLayout(p.OptionLayout),
			AnswerLatex:       sanitizeSafeText(strings.TrimSpace(p.AnswerLatex), 20_000),
			AnalysisLatex:     sanitizeSafeText(strings.TrimSpace(p.AnalysisLatex), 20_000),
			Rubric:            normalizeRubricJSON(p.Rubric),
			FigureSvg:         p.FigureSvg,
			FigureImageKey:    p.FigureImageKey,
		})
	}
	return out
}

func clampDiagramSpec(spec map[string]any) map[string]any {
	if len(spec) == 0 {
		return nil
	}
	b, err := json.Marshal(spec)
	if err != nil || len(b) > maxZodDiagramSpecBytes {
		return nil
	}
	return spec
}

func normalizeQuestionNoField(raw string, fallbackIdx int) string {
	no := sanitizeSafeTrimmed(raw, 64)
	if no == "" {
		return strconv.Itoa(fallbackIdx + 1)
	}
	return no
}
