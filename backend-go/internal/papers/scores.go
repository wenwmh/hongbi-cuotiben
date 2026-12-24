package papers

import (
	"fmt"
	"math"
	"strings"
)

func roundCents(v float64) int64 {
	return int64(math.Round(v * 100))
}

func sumPartsMaxScore(parts []QuestionPart) float64 {
	var sum float64
	for _, p := range parts {
		sum += p.MaxScore
	}
	return math.Round(sum*100) / 100
}

func alignCompositeMaxScore(parts []QuestionPart, fallback float64) float64 {
	if len(parts) > 0 {
		return sumPartsMaxScore(parts)
	}
	return fallback
}

func scalePartScores(parts []QuestionPart, targetMax float64) map[string]float64 {
	out := make(map[string]float64, len(parts))
	if len(parts) == 0 {
		return out
	}
	targetCents := roundCents(targetMax)
	var baseTotal float64
	for _, p := range parts {
		if p.MaxScore > 0 {
			baseTotal += p.MaxScore
		}
	}
	var assigned int64
	for i, p := range parts {
		if i == len(parts)-1 {
			rem := targetCents - assigned
			if rem < 0 {
				rem = 0
			}
			out[p.ID] = float64(rem) / 100
		} else {
			var share int64
			if baseTotal > 0 {
				pos := p.MaxScore
				if pos < 0 {
					pos = 0
				}
				share = int64(math.Round(float64(targetCents) * pos / baseTotal))
			} else {
				share = int64(math.Round(float64(targetCents) / float64(len(parts))))
			}
			if share < 0 {
				share = 0
			}
			if share > targetCents-assigned {
				share = targetCents - assigned
			}
			assigned += share
			out[p.ID] = float64(share) / 100
		}
	}
	return out
}

func applyPartScoresOverride(parts []QuestionPart, override map[string]float64) []QuestionPart {
	if len(parts) == 0 {
		return []QuestionPart{}
	}
	out := make([]QuestionPart, len(parts))
	for i, p := range parts {
		cp := p
		if override != nil {
			if v, ok := override[p.ID]; ok {
				cp.MaxScore = v
			}
		}
		out[i] = cp
	}
	return out
}

func resolveCompositeSlotScores(
	parts []QuestionPart,
	defaultMaxScore float64,
	requestedMaxScore *float64,
	requestedOverride map[string]float64,
) (float64, map[string]float64, error) {
	if len(parts) == 0 {
		if len(requestedOverride) > 0 {
			return 0, nil, errBadRequest("非复合题不支持设置小问分值覆写")
		}
		if requestedMaxScore != nil {
			return *requestedMaxScore, nil, nil
		}
		return defaultMaxScore, nil, nil
	}
	validIDs := make(map[string]bool, len(parts))
	for _, p := range parts {
		validIDs[p.ID] = true
	}
	baseSum := sumPartsMaxScore(parts)
	if requestedOverride != nil {
		for pid := range requestedOverride {
			if !validIDs[pid] {
				return 0, nil, errBadRequest("小问分值覆写包含无效的小问 ID：" + pid)
			}
		}
		adjSum := sumPartsMaxScore(applyPartScoresOverride(parts, requestedOverride))
		if requestedMaxScore != nil {
			if roundCents(*requestedMaxScore) != roundCents(adjSum) {
				return 0, nil, errBadRequest("复合题试卷总分必须等于各小问覆写分值之和")
			}
			return *requestedMaxScore, requestedOverride, nil
		}
		return adjSum, requestedOverride, nil
	}
	if requestedMaxScore != nil && roundCents(*requestedMaxScore) != roundCents(baseSum) {
		return *requestedMaxScore, scalePartScores(parts, *requestedMaxScore), nil
	}
	return baseSum, nil, nil
}

func reconcileSlotAfterErrata(
	updatedParts []QuestionPart,
	updatedDefaultMax, prevDefaultMax float64,
	slotMax float64,
	slotOverride map[string]float64,
) (float64, map[string]float64, bool) {
	if len(updatedParts) == 0 {
		return slotMax, nil, slotOverride != nil
	}
	hadCustom := slotOverride != nil || roundCents(slotMax) != roundCents(prevDefaultMax)
	if !hadCustom {
		nextMax := sumPartsMaxScore(updatedParts)
		changed := roundCents(slotMax) != roundCents(nextMax) || slotOverride != nil
		return nextMax, nil, changed
	}
	validIDs := make(map[string]bool, len(updatedParts))
	for _, p := range updatedParts {
		validIDs[p.ID] = true
	}
	if slotOverride != nil {
		allValid := true
		for k := range slotOverride {
			if !validIDs[k] {
				allValid = false
				break
			}
		}
		if allValid && roundCents(sumPartsMaxScore(applyPartScoresOverride(updatedParts, slotOverride))) == roundCents(slotMax) {
			return slotMax, slotOverride, false
		}
	}
	if roundCents(slotMax) == roundCents(updatedDefaultMax) {
		return slotMax, nil, true
	}
	return slotMax, scalePartScores(updatedParts, slotMax), true
}

func allocateUniqueIDs(rawIDs []string, fallbackPrefix string) []string {
	res := make([]string, len(rawIDs))
	reserved := make(map[string]bool, len(rawIDs))
	for i, raw := range rawIDs {
		t := strings.TrimSpace(raw)
		if t != "" && validIDRe.MatchString(t) && !reserved[t] {
			reserved[t] = true
			res[i] = t
		}
	}
	for i, raw := range rawIDs {
		if res[i] != "" {
			continue
		}
		t := strings.TrimSpace(raw)
		var cand string
		if t != "" && validIDRe.MatchString(t) {
			suffix := 2
			for {
				tag := fmt.Sprintf("-%d", suffix)
				suffix++
				base := t
				if len(base) > 128-len(tag) {
					base = base[:128-len(tag)]
				}
				cand = base + tag
				if !reserved[cand] {
					break
				}
			}
		} else {
			seq := i + 1
			for {
				cand = fmt.Sprintf("%s%d", fallbackPrefix, seq)
				seq++
				if !reserved[cand] {
					break
				}
			}
		}
		reserved[cand] = true
		res[i] = cand
	}
	return res
}

func validateSubFigureImageKeys(
	existingStruct []StructuredOption,
	existingParts []QuestionPart,
	nextStruct []StructuredOption,
	nextParts []QuestionPart,
) error {
	allowed := make(map[string]bool)
	for _, o := range existingStruct {
		if k := derefStr(o.FigureImageKey); k != "" {
			allowed[k] = true
		}
	}
	for _, p := range existingParts {
		if k := derefStr(p.FigureImageKey); k != "" {
			allowed[k] = true
		}
		for _, o := range p.StructuredOptions {
			if k := derefStr(o.FigureImageKey); k != "" {
				allowed[k] = true
			}
		}
	}
	for _, o := range nextStruct {
		if k := derefStr(o.FigureImageKey); k != "" && !allowed[k] {
			return errBadRequest("不允许直接引用未授权的子题或选项配图路径")
		}
	}
	for _, p := range nextParts {
		if k := derefStr(p.FigureImageKey); k != "" && !allowed[k] {
			return errBadRequest("不允许直接引用未授权的子题或选项配图路径")
		}
		for _, o := range p.StructuredOptions {
			if k := derefStr(o.FigureImageKey); k != "" && !allowed[k] {
				return errBadRequest("不允许直接引用未授权的子题或选项配图路径")
			}
		}
	}
	return nil
}
