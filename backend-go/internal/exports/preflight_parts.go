package exports

import (
	"fmt"
	"strings"
)

func (p *preflightCtx) inspectPart(q ExportQuestion, qidPtr *string, part QuestionPart, hasAnyMain bool) {
	if IsMathVectorKind(part.FigureKind) {
		old := p.vectorOnly
		p.vectorOnly = true
		defer func() { p.vectorOnly = old }()
		q.FigureKind = part.FigureKind
	}
	pLabel := FormatPartNo(part.PartNo)
	pRaster := p.hasRaster(ptrStr(part.FigureImageKey))
	pSVG := SanitizeSVG(ptrStr(part.FigureSVG)) != ""
	pTikZ := strings.TrimSpace(ptrStr(part.FigureTikZ)) != ""
	hasPartFig := pRaster || pSVG || pTikZ
	if pRaster {
		p.rasterCount++
	} else if pSVG || pTikZ {
		p.vectorCount++
		if !pTikZ && pSVG {
			p.hasNonTikZVec = true
		}
	}
	pOpts := OrderStructuredOptions(part.StructuredOptions)
	var pStats []optPresence
	var pAnyOptFig, pAllOptFig, pAnyKey, pAllEmpty bool
	if part.OptionLayout != "in_stem_figure" {
		pStats, pAnyOptFig, pAllOptFig, pAnyKey, pAllEmpty, _ = p.scanOptions(pOpts)
	}
	if part.OptionLayout != "in_stem_figure" && (pAnyOptFig || pAnyKey || (part.Kind == "choice" && pAllEmpty)) {
		for _, st := range pStats {
			if !st.hasRaster && !st.hasSVG && !st.hasTikZ {
				nk := strings.ToUpper(strings.TrimSpace(st.opt.Key))
				p.issues = append(p.issues, PaperExportPreflightIssue{
					PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
					Reason: fmt.Sprintf("%s 缺少选项 %s 配图", pLabel, nk), Target: "part_option",
					OptionKey: nk, PartID: part.ID, PartNo: part.PartNo,
				})
			}
		}
	}
	if part.OptionLayout == "in_stem_figure" {
		if !hasPartFig {
			p.issues = append(p.issues, PaperExportPreflightIssue{
				PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
				Reason: fmt.Sprintf("%s 缺少配图（该小问选项内嵌于小问配图）", pLabel),
				Target: "part", PartID: part.ID, PartNo: part.PartNo,
			})
		}
	} else if strings.TrimSpace(ptrStr(part.FigureImageKey)) != "" && !hasPartFig {
		p.issues = append(p.issues, PaperExportPreflightIssue{
			PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
			Reason: fmt.Sprintf("%s 原图文件缺失", pLabel),
			Target: "part", PartID: part.ID, PartNo: part.PartNo,
		})
	} else if reStrongStemCue.MatchString(part.StemLatex) && !pAllOptFig && !hasPartFig && !hasAnyMain {
		p.issues = append(p.issues, PaperExportPreflightIssue{
			PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
			Reason: fmt.Sprintf("%s 缺少配图", pLabel),
			Target: "part", PartID: part.ID, PartNo: part.PartNo,
		})
	}
	usesPartTikZ := pTikZ && !(q.FigureMode == "image" && pRaster) &&
		(q.FigureMode == "svg" || IsMathVectorKind(q.FigureKind) || !pRaster)
	usesPartVec := !(q.FigureMode == "image" && pRaster) &&
		(usesPartTikZ || (pSVG && (q.FigureMode == "svg" || IsMathVectorKind(q.FigureKind) || !pRaster)))
	if pRaster && !usesPartVec {
		if w := p.findWarn(q, "part_figure", []string{part.ID, NormalizeQuestionNo(part.PartNo)}, ptrStr(part.FigureImageKey)); w != nil {
			p.issues = append(p.issues, PaperExportPreflightIssue{
				PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
				Reason: fmt.Sprintf("%s %s", pLabel, formatSpatialWarningReason(w.VerificationStatus, w.VerificationNote)),
				Target: "part", PartID: part.ID, PartNo: part.PartNo, WarningCode: w.VerificationStatus,
			})
		}
	}
	if usesPartTikZ {
		if reason := InspectTikZQualityIssue(ptrStr(part.FigureTikZ)); reason != "" {
			p.issues = append(p.issues, PaperExportPreflightIssue{
				PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
				Reason: fmt.Sprintf("%s %s", pLabel, reason),
				Target: "part", PartID: part.ID, PartNo: part.PartNo, WarningCode: "tikz_quality_warning",
			})
		}
	}
	preferOrigPartOpts := shouldPreferOriginalForOptions(pOpts, q.FigureMode, q.FigureKind)
	for _, st := range pStats {
		if !st.hasRaster || (!preferOrigPartOpts && (st.hasSVG || st.hasTikZ)) {
			continue
		}
		nk := strings.ToUpper(strings.TrimSpace(st.opt.Key))
		if w := p.findWarn(q, "part_option_figure", []string{part.ID + ":" + nk}, ptrStr(st.opt.FigureImageKey)); w != nil {
			p.issues = append(p.issues, PaperExportPreflightIssue{
				PaperQuestionID: q.ID, QuestionID: qidPtr, No: q.No, OrderIndex: q.OrderIndex,
				Reason: fmt.Sprintf("%s 选项 %s %s", pLabel, nk, formatSpatialWarningReason(w.VerificationStatus, w.VerificationNote)),
				Target: "part_option", OptionKey: nk, PartID: part.ID, PartNo: part.PartNo, WarningCode: w.VerificationStatus,
			})
		}
	}
}
