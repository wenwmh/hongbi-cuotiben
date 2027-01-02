package mistakesync

import (
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
)

type mistakeMutationKind int

const (
	mutationFull mistakeMutationKind = iota
	mutationFigureOnly
	mutationTouchOnly
)

type mistakeMutationPlan struct {
	kind           mistakeMutationKind
	nextQuestionID *string
	stemLatex      string
	analysisLatex  string
	scrubAnalysis  bool
	figureSvg      *string
	figureImageKey *string
	figureMode     string
	normalizedText string
	preserveEmbed  bool
	embedLiteral   string
	embedSpace     string
}

func planTeacherMistakeUpdate(
	m lockedMistakeRow,
	p SyncQuestionParams,
	mode SyncMode,
	unverified bool,
) mistakeMutationPlan {
	nextQID := resolveNextQuestionID(m.QuestionID, p.QuestionID)
	if mode != ModeFull {
		return planVisiblePartialMedia(m, p, nextQID, mode, unverified)
	}
	nextAna := ""
	if !unverified {
		nextAna = p.AnalysisLatex
	}
	nextKey := reusableFigureKey(p.FigureKind, p.FigureImageKey)
	nextSvg := trimNonEmptyPtr(p.FigureSvg)
	preserveEmbed := m.NormalizedText == p.NormalizedText
	embLit, embSpace := computeTeacherEmbed(p, preserveEmbed)
	return mistakeMutationPlan{
		kind:           mutationFull,
		nextQuestionID: nextQID,
		stemLatex:      p.StemLatex,
		analysisLatex:  nextAna,
		figureSvg:      nextSvg,
		figureImageKey: nextKey,
		figureMode:     resolveFigureMode(p.FigureMode, nextKey, nextSvg),
		normalizedText: p.NormalizedText,
		preserveEmbed:  preserveEmbed,
		embedLiteral:   embLit,
		embedSpace:     embSpace,
	}
}

func computeTeacherEmbed(p SyncQuestionParams, preserve bool) (string, string) {
	if preserve || !p.AutoLocalEmbed || p.ComputeEmbed == nil {
		return "", ""
	}
	seed := p.NormalizedText
	if strings.TrimSpace(seed) == "" {
		seed = p.StemLatex
	}
	return p.ComputeEmbed(seed)
}

func planStudentMistakeUpdate(
	m lockedMistakeRow,
	p SyncQuestionParams,
	mode SyncMode,
	unverified bool,
) mistakeMutationPlan {
	nextQID := resolveNextQuestionID(m.QuestionID, p.QuestionID)
	if !m.BatchShowAnswers {
		return planHiddenStudentUpdate(m, p, nextQID, mode)
	}
	if mode != ModeFull {
		return planVisiblePartialMedia(m, p, nextQID, mode, unverified)
	}
	nextAna := ""
	if !unverified {
		nextAna = p.AnalysisLatex
	}
	nextKey := reusableFigureKey(p.FigureKind, p.FigureImageKey)
	nextSvg := trimNonEmptyPtr(p.FigureSvg)
	return mistakeMutationPlan{
		kind:           mutationFull,
		nextQuestionID: nextQID,
		stemLatex:      p.StemLatex,
		analysisLatex:  nextAna,
		figureSvg:      nextSvg,
		figureImageKey: nextKey,
		figureMode:     resolveFigureMode(p.FigureMode, nextKey, nextSvg),
		normalizedText: p.NormalizedText,
		preserveEmbed:  m.NormalizedText == p.NormalizedText,
	}
}

func planHiddenStudentUpdate(
	m lockedMistakeRow,
	p SyncQuestionParams,
	nextQID *string,
	mode SyncMode,
) mistakeMutationPlan {
	if mode == ModeFull {
		return mistakeMutationPlan{
			kind:           mutationFull,
			nextQuestionID: nextQID,
			stemLatex:      p.StemLatex,
			analysisLatex:  "",
			figureMode:     "auto",
			normalizedText: p.NormalizedText,
			preserveEmbed:  m.NormalizedText == p.NormalizedText,
		}
	}
	if mode == ModeTouchOnly &&
		trimNonEmptyPtr(m.FigureImageKey) == nil &&
		trimNonEmptyPtr(m.FigureSvg) == nil &&
		m.AnalysisLatex == "" {
		return mistakeMutationPlan{
			kind:           mutationTouchOnly,
			nextQuestionID: nextQID,
		}
	}
	return mistakeMutationPlan{
		kind:           mutationFigureOnly,
		nextQuestionID: nextQID,
		scrubAnalysis:  true,
		figureMode:     "auto",
	}
}

func planVisiblePartialMedia(
	m lockedMistakeRow,
	p SyncQuestionParams,
	nextQID *string,
	mode SyncMode,
	scrubAnalysis bool,
) mistakeMutationPlan {
	switch mode {
	case ModeRecropStem:
		nextKey := reusableFigureKey(p.FigureKind, p.FigureImageKey)
		nextSvg := trimNonEmptyPtr(m.FigureSvg)
		return mistakeMutationPlan{
			kind:           mutationFigureOnly,
			nextQuestionID: nextQID,
			scrubAnalysis:  scrubAnalysis,
			figureSvg:      nextSvg,
			figureImageKey: nextKey,
			figureMode:     resolveFigureMode("image", nextKey, nextSvg),
		}
	case ModeClearStem:
		return mistakeMutationPlan{
			kind:           mutationFigureOnly,
			nextQuestionID: nextQID,
			scrubAnalysis:  scrubAnalysis,
			figureMode:     "auto",
		}
	case ModeRedrawSVG:
		nextSvg := trimNonEmptyPtr(p.FigureSvg)
		return mistakeMutationPlan{
			kind:           mutationFigureOnly,
			nextQuestionID: nextQID,
			scrubAnalysis:  scrubAnalysis,
			figureSvg:      nextSvg,
			figureImageKey: nil,
			figureMode:     resolveFigureMode("svg", nil, nextSvg),
		}
	default:
		existingKey := trimNonEmptyPtr(m.FigureImageKey)
		if existingKey != nil && reusableFigureKey(p.FigureKind, existingKey) == nil {
			nextSvg := trimNonEmptyPtr(m.FigureSvg)
			return mistakeMutationPlan{
				kind:           mutationFigureOnly,
				nextQuestionID: nextQID,
				scrubAnalysis:  scrubAnalysis,
				figureSvg:      nextSvg,
				figureImageKey: nil,
				figureMode:     resolveFigureMode(m.FigureMode, nil, nextSvg),
			}
		}
		return mistakeMutationPlan{
			kind:           mutationTouchOnly,
			nextQuestionID: nextQID,
			scrubAnalysis:  scrubAnalysis,
			figureImageKey: existingKey,
		}
	}
}

func cleanPaperQuestionIDs(ids []string) ([]string, map[string]struct{}) {
	set := make(map[string]struct{}, len(ids))
	out := make([]string, 0, len(ids))
	for _, raw := range ids {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if _, exists := set[trimmed]; !exists {
			set[trimmed] = struct{}{}
			out = append(out, trimmed)
		}
	}
	sort.Strings(out)
	return out, set
}

func resolveNextQuestionID(existing *string, target string) *string {
	if trimmed := strings.TrimSpace(target); trimmed != "" {
		return &trimmed
	}
	return trimNonEmptyPtr(existing)
}

func reusableFigureKey(figureKind string, rawKey *string) *string {
	trimmed := trimNonEmptyPtr(rawKey)
	if trimmed == nil {
		return nil
	}
	return trimNonEmptyPtr(figurepolicy.ReusableImageKey(figureKind, trimmed))
}

func resolveFigureMode(requested string, key, svg *string) string {
	if key == nil && svg == nil {
		return "auto"
	}
	if key == nil {
		if requested == "auto" {
			return "auto"
		}
		return "svg"
	}
	if svg == nil {
		if requested == "auto" {
			return "auto"
		}
		return "image"
	}
	switch requested {
	case "svg", "image", "auto":
		return requested
	default:
		return "auto"
	}
}

func monotonicUpdatedAt(existing, candidate time.Time) time.Time {
	ex := existing.UTC().Truncate(time.Millisecond)
	ts := candidate.UTC().Truncate(time.Millisecond)
	if !ts.After(ex) {
		return ex.Add(time.Millisecond)
	}
	return ts
}

func trimNonEmptyPtr(p *string) *string {
	if p == nil {
		return nil
	}
	t := strings.TrimSpace(*p)
	if t == "" {
		return nil
	}
	return &t
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
