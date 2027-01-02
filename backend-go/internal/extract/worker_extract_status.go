package extract

import (
	"bytes"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

func extractRowPoolStatus(sourceKind string, pl plannedExtractRow, rowAnalysis string, reviewedSvgHash *string) string {
	row := pl.row
	if domainpolicy.HasPlaceholderStem(row.StemLatex, row.No, pl.partsRaw) {
		return "incomplete"
	}
	if row.missingFigure() || extractRowHasFigureProblem(pl) {
		return "incomplete"
	}
	if sourceKind == "draft" || row.AnswerConflict {
		return "candidate"
	}
	switch strings.ToLower(strings.TrimSpace(row.MathWitnessStatus)) {
	case "unverified", "falsified":
		return "candidate"
	}
	if row.AnswerSource != "official" && row.AnswerSource != "teacher" {
		return "candidate"
	}
	if domainpolicy.HasUnresolvedWarning(rowAnalysis, pl.partsRaw) {
		return "candidate"
	}
	if domainpolicy.PendingVectorReview(row.FigureKind, derefTrim(row.FigureSvg), reviewedSvgHash) {
		return "candidate"
	}
	return "verified"
}

func extractRowHasFigureProblem(pl plannedExtractRow) bool {
	row := pl.row
	partMetaKind := make(map[string]string, len(row.PartFigures))
	for _, pf := range row.PartFigures {
		if pf.FigureKind == "" {
			continue
		}
		if pf.PartID != "" {
			partMetaKind[pf.PartID] = pf.FigureKind
		}
		if normNo := NormalizeQuestionNo(pf.PartNo); normNo != "" {
			partMetaKind["no::"+normNo] = pf.FigureKind
		}
	}

	expOpts := make([]exports.StructuredOption, len(pl.nextOpts))
	for i, o := range pl.nextOpts {
		expOpts[i] = exports.StructuredOption{
			Key: o.Key, ContentLatex: o.ContentLatex, FigureSVG: o.FigureSvg, FigureImageKey: o.FigureImageKey,
		}
	}
	expParts := make([]exports.QuestionPart, len(pl.nextParts))
	for i, p := range pl.nextParts {
		pKind := p.FigureKind
		if pKind == "" {
			if k, ok := partMetaKind[p.ID]; ok {
				pKind = k
			} else if k, ok := partMetaKind["no::"+NormalizeQuestionNo(p.PartNo)]; ok {
				pKind = k
			}
		}
		pOpts := make([]exports.StructuredOption, len(p.StructuredOptions))
		for j, po := range p.StructuredOptions {
			pOpts[j] = exports.StructuredOption{
				Key: po.Key, ContentLatex: po.ContentLatex, FigureSVG: po.FigureSvg, FigureImageKey: po.FigureImageKey,
			}
		}
		expParts[i] = exports.QuestionPart{
			ID: p.ID, PartNo: p.PartNo, Kind: p.Kind, MaxScore: p.MaxScore,
			StemLatex: p.StemLatex, OptionLayout: p.OptionLayout, FigureKind: pKind,
			FigureSVG: p.FigureSvg, FigureImageKey: p.FigureImageKey, StructuredOptions: pOpts,
		}
	}
	diagTrim := bytes.TrimSpace(pl.diagSpecRaw)
	media := exports.ExportQuestion{
		FigureKind:        row.FigureKind,
		StemLatex:         row.StemLatex,
		OptionLayout:      pl.optLayout,
		FigureImageKey:    derefTrim(pl.stemFigKey),
		FigureSVG:         derefTrim(row.FigureSvg),
		FigureTikZ:        derefTrim(row.FigureTikz),
		HasDiagramSpec:    len(diagTrim) > 0 && !bytes.Equal(diagTrim, []byte("null")),
		StructuredOptions: expOpts,
		Parts:             expParts,
	}
	if media.AssemblyVectorProblem() != "" {
		return true
	}

	hasValidSVG := func(svg *string) bool {
		return svg != nil && exports.SanitizeSVG(*svg) != ""
	}
	hasValidBitmap := func(key *string) bool {
		k := derefTrim(key)
		return k != "" && !history.UnreviewedBitmap(k)
	}
	// Check every vector PartFigure & OptionFigure explicitly (catches Stage-2 timeout without SVG).
	for _, pf := range row.PartFigures {
		if !exports.IsMathVectorKind(pf.FigureKind) {
			continue
		}
		found := false
		for _, p := range pl.nextParts {
			if (pf.PartID != "" && p.ID == pf.PartID) || (pf.PartNo != "" && NormalizeQuestionNo(p.PartNo) == NormalizeQuestionNo(pf.PartNo)) {
				found = true
				if !hasValidSVG(p.FigureSvg) {
					return true
				}
				break
			}
		}
		if !found {
			return true
		}
	}
	for _, of := range row.OptionFigures {
		if !exports.IsMathVectorKind(of.FigureKind) {
			continue
		}
		wantKey := strings.ToUpper(strings.TrimSpace(of.OptionKey))
		opts := pl.nextOpts
		if of.PartID != "" || of.PartNo != "" {
			opts = nil
			for _, p := range pl.nextParts {
				if (of.PartID != "" && p.ID == of.PartID) || (of.PartNo != "" && NormalizeQuestionNo(p.PartNo) == NormalizeQuestionNo(of.PartNo)) {
					opts = p.StructuredOptions
					break
				}
			}
		}
		found := false
		for _, o := range opts {
			if strings.ToUpper(strings.TrimSpace(o.Key)) == wantKey {
				found = true
				if !hasValidSVG(o.FigureSvg) {
					return true
				}
				break
			}
		}
		if !found {
			return true
		}
	}

	// Enforce valid figure presence when option_layout == "in_stem_figure" (top-level & parts).
	if pl.optLayout == "in_stem_figure" {
		if !hasValidSVG(row.FigureSvg) && (exports.IsMathVectorKind(row.FigureKind) || !hasValidBitmap(pl.stemFigKey)) {
			return true
		}
	}
	for i, p := range pl.nextParts {
		if p.OptionLayout == "in_stem_figure" {
			effKind := expParts[i].FigureKind
			if effKind == "" {
				effKind = row.FigureKind
			}
			if !hasValidSVG(p.FigureSvg) && (exports.IsMathVectorKind(row.FigureKind) || exports.IsMathVectorKind(effKind) || !hasValidBitmap(p.FigureImageKey)) {
				return true
			}
		}
	}

	// Reject unreviewed legacy bitmaps across stem, options, and parts.
	if k := derefTrim(pl.stemFigKey); k != "" && history.UnreviewedBitmap(k) {
		return true
	}
	for _, o := range pl.nextOpts {
		if k := derefTrim(o.FigureImageKey); k != "" && history.UnreviewedBitmap(k) {
			return true
		}
	}
	for _, p := range pl.nextParts {
		if k := derefTrim(p.FigureImageKey); k != "" && history.UnreviewedBitmap(k) {
			return true
		}
		for _, po := range p.StructuredOptions {
			if k := derefTrim(po.FigureImageKey); k != "" && history.UnreviewedBitmap(k) {
				return true
			}
		}
	}
	return false
}
