package grader

import (
	"fmt"
	"sort"
	"strings"

	"golang.org/x/text/unicode/norm"
)

func normalizeSolvedAnswerSource(raw, answer string, analysis ...string) string {
	hasAnalysis := false
	for _, a := range analysis {
		if strings.TrimSpace(a) != "" {
			hasAnalysis = true
			break
		}
	}
	if strings.TrimSpace(answer) == "" && !hasAnalysis {
		return "none"
	}
	switch strings.TrimSpace(raw) {
	case "official", "ai_generated", "teacher":
		return strings.TrimSpace(raw)
	default:
		return "ai_generated"
	}
}

func solvedAnswerSourceRank(src string) int {
	switch strings.TrimSpace(src) {
	case "teacher":
		return 4
	case "official":
		return 3
	case "ai_generated":
		return 2
	default:
		return 1
	}
}

func normSolvedAnswer(s string) string {
	return strings.Join(strings.Fields(norm.NFKC.String(strings.TrimSpace(s))), " ")
}

func unionSolvedPages(a, b []int) []int {
	if len(a) == 0 && len(b) == 0 {
		return nil
	}
	seen := make(map[int]bool, len(a)+len(b))
	out := make([]int, 0, len(a)+len(b))
	for _, p := range a {
		if p > 0 && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	for _, p := range b {
		if p > 0 && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	sort.Ints(out)
	return out
}

type solvedAnswerBundle struct {
	Answer        string
	Analysis      string
	Source        string
	EvidencePages []int
	Conflict      bool
	ConflictNote  string
}

// mergeSolvedAnswerBundles merges multi-window solve-anchor (answer, analysis, answerSource, evidencePages)
// atomically (#101): higher-provenance official answers are never overwritten by longer AI candidates,
// and answer+analysis are never spliced across conflicting candidates.
func mergeSolvedAnswerBundles(existing, incoming solvedAnswerBundle) solvedAnswerBundle {
	exEmpty := strings.TrimSpace(existing.Answer) == "" && strings.TrimSpace(existing.Analysis) == ""
	inEmpty := strings.TrimSpace(incoming.Answer) == "" && strings.TrimSpace(incoming.Analysis) == ""
	if exEmpty && !inEmpty {
		return incoming
	}
	if inEmpty {
		return existing
	}

	exRank := solvedAnswerSourceRank(existing.Source)
	inRank := solvedAnswerSourceRank(incoming.Source)
	if inRank > exRank {
		return incoming
	}
	if exRank > inRank {
		return existing
	}

	exAns := normSolvedAnswer(existing.Answer)
	inAns := normSolvedAnswer(incoming.Answer)
	mergedPages := unionSolvedPages(existing.EvidencePages, incoming.EvidencePages)
	if exAns == "" && inAns != "" {
		res := incoming
		res.EvidencePages = mergedPages
		return res
	}
	if inAns == "" && exAns != "" {
		res := existing
		res.EvidencePages = mergedPages
		return res
	}
	if exAns == inAns {
		chosen := existing
		if len(strings.TrimSpace(incoming.Analysis)) > len(strings.TrimSpace(existing.Analysis)) {
			chosen = incoming
		}
		chosen.EvidencePages = mergedPages
		chosen.Conflict = existing.Conflict || incoming.Conflict
		if chosen.ConflictNote == "" {
			chosen.ConflictNote = firstNonEmpty(existing.ConflictNote, incoming.ConflictNote)
		}
		return chosen
	}

	out := existing
	out.EvidencePages = mergedPages
	out.Conflict = true
	note := fmt.Sprintf("[多窗口定锚答案冲突待核] 保留(%s)「%s」，另一窗口(页码 %v)给出「%s」，请人工核对",
		firstNonEmpty(existing.Source, "ai_generated"),
		TruncateRunes(strings.TrimSpace(existing.Answer), 120),
		incoming.EvidencePages,
		TruncateRunes(strings.TrimSpace(incoming.Answer), 120),
	)
	if out.ConflictNote == "" {
		out.ConflictNote = note
	} else if !strings.Contains(out.ConflictNote, note) {
		out.ConflictNote = out.ConflictNote + "；" + note
	}
	return out
}

func rubricPointsSum(rubric []RubricItem) float64 {
	var cents int64
	for _, r := range rubric {
		cents += ToScoreCents(r.Points)
	}
	return float64(cents) / 100.0
}

func hasAnchoredRubric(q solvedCandidate) bool {
	return len(q.Rubric) > 0 && q.MaxScore != nil && SameScore(rubricPointsSum(q.Rubric), *q.MaxScore)
}

func mergeSolvedQuestions(existing, incoming solvedCandidate) solvedCandidate {
	chosenMax := existing.MaxScore
	chosenRubric := existing.Rubric
	switch {
	case len(existing.Rubric) > 0 && len(incoming.Rubric) > 0:
		exA, inA := hasAnchoredRubric(existing), hasAnchoredRubric(incoming)
		if (inA && !exA) || (inA == exA && len(incoming.Rubric) > len(existing.Rubric)) {
			chosenMax = incoming.MaxScore
			chosenRubric = incoming.Rubric
		}
	case len(incoming.Rubric) > 0:
		if incoming.MaxScore != nil {
			chosenMax = incoming.MaxScore
			chosenRubric = incoming.Rubric
		} else {
			inSum := rubricPointsSum(incoming.Rubric)
			if existing.MaxScore == nil || SameScore(*existing.MaxScore, inSum) {
				chosenMax = existing.MaxScore
				chosenRubric = incoming.Rubric
			}
		}
	case len(existing.Rubric) > 0:
		if existing.MaxScore == nil && incoming.MaxScore != nil {
			if SameScore(*incoming.MaxScore, rubricPointsSum(existing.Rubric)) {
				chosenMax = incoming.MaxScore
				chosenRubric = existing.Rubric
			} else {
				chosenMax = incoming.MaxScore
				chosenRubric = []RubricItem{}
			}
		}
	default:
		if (existing.MaxScore == nil && incoming.MaxScore != nil) ||
			(existing.MaxScore != nil && *existing.MaxScore == 0 && incoming.MaxScore != nil && *incoming.MaxScore > 0) {
			chosenMax = incoming.MaxScore
		}
	}
	pickRicher := func(a, b string) string {
		if a == "" {
			return b
		}
		if b == "" {
			return a
		}
		if len(b) > len(a) {
			return b
		}
		return a
	}
	chosenKind := existing.Kind
	if (!existing.HasExplicitKind && incoming.HasExplicitKind) ||
		(existing.Kind == "written" && incoming.Kind != "written" && len(existing.Rubric) == 0) {
		chosenKind = incoming.Kind
	}
	mergedAns := mergeSolvedAnswerBundles(
		solvedAnswerBundle{
			Answer: existing.AnswerLatex, Analysis: existing.AnalysisLatex,
			Source: existing.AnswerSource, EvidencePages: existing.EvidencePages,
			Conflict: existing.AnswerConflict, ConflictNote: existing.ConflictNote,
		},
		solvedAnswerBundle{
			Answer: incoming.AnswerLatex, Analysis: incoming.AnalysisLatex,
			Source: incoming.AnswerSource, EvidencePages: incoming.EvidencePages,
			Conflict: incoming.AnswerConflict, ConflictNote: incoming.ConflictNote,
		},
	)
	return solvedCandidate{
		No:              existing.No,
		Kind:            chosenKind,
		HasExplicitKind: existing.HasExplicitKind || incoming.HasExplicitKind,
		MaxScore:        chosenMax,
		StemLatex:       pickRicher(existing.StemLatex, incoming.StemLatex),
		AnswerLatex:     mergedAns.Answer,
		AnalysisLatex:   mergedAns.Analysis,
		AnswerSource:    mergedAns.Source,
		EvidencePages:   mergedAns.EvidencePages,
		AnswerConflict:  mergedAns.Conflict,
		ConflictNote:    mergedAns.ConflictNote,
		WitnessVerified: existing.WitnessVerified || incoming.WitnessVerified,
		Rubric:          chosenRubric,
	}
}
