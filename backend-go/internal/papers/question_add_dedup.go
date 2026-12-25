package papers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func normSolutionText(s string) string {
	t := strings.TrimSpace(s)
	t = strings.ReplaceAll(t, "\r\n", "\n")
	return strings.ReplaceAll(t, "\r", "\n")
}

// sameQuestionSolution matches packages/schema/src/index.ts sameQuestionSolution.
func sameQuestionSolution(
	leftAns, leftAna string, leftParts []QuestionPart,
	rightAns, rightAna string, rightParts []QuestionPart,
) bool {
	if normSolutionText(leftAns) != normSolutionText(rightAns) ||
		normSolutionText(leftAna) != normSolutionText(rightAna) {
		return false
	}
	if len(leftParts) != len(rightParts) {
		return false
	}
	for i := range leftParts {
		if normSolutionText(leftParts[i].AnswerLatex) != normSolutionText(rightParts[i].AnswerLatex) ||
			normSolutionText(leftParts[i].AnalysisLatex) != normSolutionText(rightParts[i].AnalysisLatex) {
			return false
		}
	}
	return true
}

type directFigureProbe struct {
	figImgKey   *string
	figSvg      *string
	figTikz     *string
	figSha      string
	structOpts  []StructuredOption
	parts       []QuestionPart
	optShaByKey map[string]string
}

func isQuestionFigureMatching(
	ctx context.Context,
	store storage.Store,
	cand sqlcgen.LockQuestionsByIDsRow,
	inc directFigureProbe,
) bool {
	hashCache := make(map[string]string)
	getKeySha := func(key *string, explicit string) string {
		if explicit != "" {
			return explicit
		}
		k := strings.TrimSpace(derefStr(key))
		if k == "" {
			return ""
		}
		if h, ok := inc.optShaByKey[k]; ok && h != "" {
			return h
		}
		if h, ok := hashCache[k]; ok {
			return h
		}
		if store == nil {
			hashCache[k] = ""
			return ""
		}
		raw, err := store.Get(ctx, k, 8*1024*1024)
		if err != nil || len(raw) == 0 {
			hashCache[k] = ""
			return ""
		}
		sum := sha256.Sum256(raw)
		h := hex.EncodeToString(sum[:])
		hashCache[k] = h
		return h
	}
	rasterMatch := func(candKey, incKey *string, incExplicit string) bool {
		ck := strings.TrimSpace(derefStr(candKey))
		ik := strings.TrimSpace(derefStr(incKey))
		candHas := ck != ""
		incHas := ik != "" || incExplicit != ""
		if candHas != incHas {
			return false
		}
		if !candHas {
			return true
		}
		if ck != "" && ik != "" && ck == ik {
			return true
		}
		ch := getKeySha(candKey, "")
		ih := getKeySha(incKey, incExplicit)
		return ch != "" && ih != "" && ch == ih
	}

	candTop := derefStr(cand.FigureImageKey) != "" || strings.TrimSpace(derefStr(cand.FigureSvg)) != "" || strings.TrimSpace(derefStr(cand.FigureTikz)) != ""
	incTop := derefStr(inc.figImgKey) != "" || inc.figSha != "" || strings.TrimSpace(derefStr(inc.figSvg)) != "" || strings.TrimSpace(derefStr(inc.figTikz)) != ""
	if candTop != incTop {
		return false
	}
	if candTop {
		if strings.TrimSpace(derefStr(cand.FigureSvg)) != strings.TrimSpace(derefStr(inc.figSvg)) {
			return false
		}
		if strings.TrimSpace(derefStr(cand.FigureTikz)) != strings.TrimSpace(derefStr(inc.figTikz)) {
			return false
		}
		if !rasterMatch(cand.FigureImageKey, inc.figImgKey, inc.figSha) {
			return false
		}
	}

	optsMatch := func(cOpts, iOpts []StructuredOption) bool {
		cHas, iHas := false, false
		for _, o := range cOpts {
			if strings.TrimSpace(derefStr(o.FigureSvg)) != "" || strings.TrimSpace(derefStr(o.FigureImageKey)) != "" {
				cHas = true
				break
			}
		}
		for _, o := range iOpts {
			if strings.TrimSpace(derefStr(o.FigureSvg)) != "" || strings.TrimSpace(derefStr(o.FigureImageKey)) != "" {
				iHas = true
				break
			}
		}
		if !cHas && !iHas {
			return true
		}
		if cHas != iHas || len(cOpts) != len(iOpts) {
			return false
		}
		byKey := make(map[string]StructuredOption, len(cOpts))
		for _, o := range cOpts {
			byKey[strings.ToUpper(strings.TrimSpace(o.Key))] = o
		}
		for _, io := range iOpts {
			co, ok := byKey[strings.ToUpper(strings.TrimSpace(io.Key))]
			if !ok {
				return false
			}
			if strings.TrimSpace(derefStr(co.FigureSvg)) != strings.TrimSpace(derefStr(io.FigureSvg)) {
				return false
			}
			if !rasterMatch(co.FigureImageKey, io.FigureImageKey, "") {
				return false
			}
		}
		return true
	}

	if !optsMatch(parseStructuredOptions(cand.StructuredOptions), inc.structOpts) {
		return false
	}

	cParts := parseQuestionParts(cand.Parts)
	partsHaveFig := func(ps []QuestionPart) bool {
		for _, p := range ps {
			if strings.TrimSpace(derefStr(p.FigureSvg)) != "" || strings.TrimSpace(derefStr(p.FigureImageKey)) != "" {
				return true
			}
			for _, o := range p.StructuredOptions {
				if strings.TrimSpace(derefStr(o.FigureSvg)) != "" || strings.TrimSpace(derefStr(o.FigureImageKey)) != "" {
					return true
				}
			}
		}
		return false
	}
	if partsHaveFig(cParts) || partsHaveFig(inc.parts) {
		if len(cParts) != len(inc.parts) {
			return false
		}
		for i := range cParts {
			if strings.TrimSpace(derefStr(cParts[i].FigureSvg)) != strings.TrimSpace(derefStr(inc.parts[i].FigureSvg)) {
				return false
			}
			if !rasterMatch(cParts[i].FigureImageKey, inc.parts[i].FigureImageKey, "") {
				return false
			}
			if !optsMatch(cParts[i].StructuredOptions, inc.parts[i].StructuredOptions) {
				return false
			}
		}
	}
	return true
}

func matchDirectPoolCandidateTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	store storage.Store,
	ownerID, fp string,
	ans, ana string,
	parts []QuestionPart,
	probe directFigureProbe,
	prelocked []sqlcgen.LockQuestionsByIDsRow,
	at time.Time,
) (*sqlcgen.LockQuestionsByIDsRow, error) {
	if fp == "" {
		return nil, nil
	}
	for _, c := range prelocked {
		if c.OwnerID != ownerID || c.PoolStatus != "verified" || c.ContentFingerprint != fp {
			continue
		}
		if !sameQuestionSolution(c.AnswerLatex, c.AnalysisLatex, parseQuestionParts(c.Parts), ans, ana, parts) {
			continue
		}
		if !isQuestionFigureMatching(ctx, store, c, probe) {
			continue
		}
		c.UsageCount++
		c.UpdatedAt = nextUpdatedAt(at, c.UpdatedAt)
		if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
			ID: c.ID, UsageCount: c.UsageCount, UpdatedAt: c.UpdatedAt,
		}); err != nil {
			return nil, err
		}
		matched := c
		return &matched, nil
	}
	return nil, nil
}
