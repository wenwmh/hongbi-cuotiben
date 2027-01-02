package mistakes

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes/sqlcgen"
)

func (s *Service) attachSources(ctx context.Context, rows []mistakeRow, metaMap map[string]*MistakeMatchMeta) ([]MistakeView, error) {
	if len(rows) == 0 {
		return []MistakeView{}, nil
	}
	var resultIDs []string
	ownerSet := make(map[string]struct{})
	for _, m := range rows {
		ownerSet[m.OwnerID] = struct{}{}
		if m.QuestionResultID != nil && *m.QuestionResultID != "" {
			resultIDs = append(resultIDs, *m.QuestionResultID)
		}
	}
	resultIDs = uniqueSorted(resultIDs)
	singleOwner := ""
	if len(ownerSet) == 1 {
		singleOwner = rows[0].OwnerID
	}

	type ownerQRKey struct {
		ownerID string
		qrID    string
	}
	srcByQR := make(map[string]sqlcgen.ListMistakeSourcesByResultIDsRow)
	histQIDByQR := make(map[ownerQRKey]string)
	histConflictQR := make(map[ownerQRKey]bool)
	if len(resultIDs) > 0 {
		srcRows, err := s.q.ListMistakeSourcesByResultIDs(ctx, sqlcgen.ListMistakeSourcesByResultIDsParams{
			Column1: resultIDs,
			Column2: singleOwner,
		})
		if err != nil {
			return nil, err
		}
		var missingQIDResults []string
		for _, sr := range srcRows {
			srcByQR[sr.QuestionResultID] = sr
			if sr.QrQuestionID == nil || *sr.QrQuestionID == "" {
				missingQIDResults = append(missingQIDResults, sr.QuestionResultID)
			}
		}
		if len(missingQIDResults) > 0 {
			hRows, err := s.q.ListHistoricalMistakeQIDsByResultIDs(ctx, sqlcgen.ListHistoricalMistakeQIDsByResultIDsParams{
				Column1: uniqueSorted(missingQIDResults),
				Column2: singleOwner,
			})
			if err != nil {
				return nil, err
			}
			for _, h := range hRows {
				if h.QuestionResultID == nil || h.QuestionID == nil {
					continue
				}
				k := ownerQRKey{ownerID: h.OwnerID, qrID: *h.QuestionResultID}
				qid := *h.QuestionID
				if prev, ok := histQIDByQR[k]; !ok {
					histQIDByQR[k] = qid
				} else if prev != qid {
					histConflictQR[k] = true
				}
			}
		}
	}

	var qIDs, pqIDs []string
	for _, m := range rows {
		var effQRQID, effQRPQID, effQRPIID string
		if m.QuestionResultID != nil {
			if sr, ok := srcByQR[*m.QuestionResultID]; ok && sr.BatchOwnerID == m.OwnerID {
				effQRQID = derefStr(sr.QrQuestionID)
				effQRPQID = derefStr(sr.QrPaperQuestionID)
				effQRPIID = derefStr(sr.QrPaperItemID)
				if effQRQID == "" {
					k := ownerQRKey{ownerID: m.OwnerID, qrID: sr.QuestionResultID}
					if histConflictQR[k] {
						effQRPQID, effQRPIID = "", ""
					} else if hq, ok := histQIDByQR[k]; ok {
						effQRQID = hq
					}
				}
			}
		}
		qid := effQRQID
		if qid == "" {
			qid = derefStr(m.QuestionID)
		}
		if qid != "" {
			qIDs = append(qIDs, qid)
		}
		pqID := derefStr(m.PaperQuestionID)
		if pqID == "" {
			pqID = effQRPQID
		}
		if pqID == "" {
			pqID = effQRPIID
		}
		if pqID != "" {
			pqIDs = append(pqIDs, pqID)
		}
	}

	poolByID := make(map[string]sqlcgen.ListPoolQuestionsByIDsRow)
	if uq := uniqueSorted(qIDs); len(uq) > 0 {
		pRows, err := s.q.ListPoolQuestionsByIDs(ctx, uq)
		if err != nil {
			return nil, err
		}
		for _, p := range pRows {
			poolByID[p.ID] = p
		}
	}
	pqByID := make(map[string]sqlcgen.ListPaperQuestionsByIDsRow)
	if upq := uniqueSorted(pqIDs); len(upq) > 0 {
		pqRows, err := s.q.ListPaperQuestionsByIDs(ctx, upq)
		if err != nil {
			return nil, err
		}
		for _, p := range pqRows {
			pqByID[p.ID] = p
		}
	}

	out := make([]MistakeView, 0, len(rows))
	for _, m := range rows {
		var authRec *sqlcgen.ListMistakeSourcesByResultIDsRow
		var effQRQID, effQRPQID, effQRPIID string
		if m.QuestionResultID != nil {
			if sr, ok := srcByQR[*m.QuestionResultID]; ok && sr.BatchOwnerID == m.OwnerID {
				srCopy := sr
				authRec = &srCopy
				effQRQID = derefStr(sr.QrQuestionID)
				effQRPQID = derefStr(sr.QrPaperQuestionID)
				effQRPIID = derefStr(sr.QrPaperItemID)
				if effQRQID == "" {
					k := ownerQRKey{ownerID: m.OwnerID, qrID: sr.QuestionResultID}
					if histConflictQR[k] {
						effQRPQID, effQRPIID = "", ""
					} else if hq, ok := histQIDByQR[k]; ok {
						effQRQID = hq
					}
				}
			}
		}
		histQID := effQRQID
		if histQID == "" {
			histQID = derefStr(m.QuestionID)
		}
		pqID := derefStr(m.PaperQuestionID)
		if pqID == "" {
			pqID = effQRPQID
		}
		if pqID == "" {
			pqID = effQRPIID
		}
		var authPool *sqlcgen.ListPoolQuestionsByIDsRow
		if histQID != "" {
			if p, ok := poolByID[histQID]; ok && p.OwnerID == m.OwnerID {
				pCopy := p
				authPool = &pCopy
			}
		}
		var slot *sqlcgen.ListPaperQuestionsByIDsRow
		if pqID != "" {
			if p, ok := pqByID[pqID]; ok && p.OwnerID == m.OwnerID {
				pCopy := p
				slot = &pCopy
			}
		}
		// matchingSlot & historicalMistake protection against slot rebind!
		var matchedSlot *sqlcgen.ListPaperQuestionsByIDsRow
		if slot != nil && (histQID == "" || slot.QuestionID == histQID) {
			matchedSlot = slot
		}
		effQID := m.QuestionID
		effPQID := m.PaperQuestionID
		stemLatex := m.StemLatex
		analysisLatex := m.AnalysisLatex
		figImg := m.FigureImageKey
		figSvg := m.FigureSvg
		figMode := m.FigureMode
		normText := m.NormalizedText
		hasEmb := m.HasEmbedding
		embSpace := m.EmbeddingSpace

		conflict := histQID != "" && m.QuestionID != nil && *m.QuestionID != "" && histQID != *m.QuestionID
		lostIdentity := (m.QuestionID == nil || *m.QuestionID == "") && slot != nil && matchedSlot == nil
		unverifiedAI := (matchedSlot != nil && (isUnverifiedAIQuestion(matchedSlot.PoolStatus, matchedSlot.AnswerSource) || hasUnresolvedAnalysisWarning(matchedSlot.AnalysisLatex, matchedSlot.Parts))) ||
			(authPool != nil && (isUnverifiedAIQuestion(authPool.PoolStatus, authPool.AnswerSource) || hasUnresolvedAnalysisWarning(authPool.AnalysisLatex, authPool.Parts))) ||
			hasUnresolvedAnalysisWarning(analysisLatex, nil)
		if conflict || lostIdentity {
			if histQID != "" {
				hCopy := histQID
				effQID = &hCopy
			}
			if matchedSlot != nil {
				idCopy := matchedSlot.ID
				effPQID = &idCopy
				stemLatex = matchedSlot.StemLatex
				if isUnverifiedAIQuestion(matchedSlot.PoolStatus, matchedSlot.AnswerSource) || hasUnresolvedAnalysisWarning(matchedSlot.AnalysisLatex, matchedSlot.Parts) {
					analysisLatex = ""
				} else {
					analysisLatex = matchedSlot.AnalysisLatex
				}
				figImg, figSvg, figMode = matchedSlot.FigureImageKey, matchedSlot.FigureSvg, matchedSlot.FigureMode
				normText = matchedSlot.NormalizedText
			} else {
				effPQID = nil
				if authPool != nil && authPool.ID == histQID {
					stemLatex = authPool.StemLatex
					if isUnverifiedAIQuestion(authPool.PoolStatus, authPool.AnswerSource) || hasUnresolvedAnalysisWarning(authPool.AnalysisLatex, authPool.Parts) {
						analysisLatex = ""
					} else {
						analysisLatex = authPool.AnalysisLatex
					}
					figImg, figSvg, figMode = authPool.FigureImageKey, authPool.FigureSvg, authPool.FigureMode
					normText = authPool.NormalizedText
				} else {
					stemLatex = ""
					if authRec != nil {
						stemLatex = derefStr(authRec.WrongExcerptLatex)
					}
					analysisLatex, figImg, figSvg, figMode, normText = "", nil, nil, "auto", ""
				}
			}
			hasEmb, embSpace = false, ""
		} else if slot != nil && matchedSlot == nil {
			effPQID = nil
		}
		if unverifiedAI {
			analysisLatex = ""
		}

		partsRaw := json.RawMessage("[]")
		optsRaw := json.RawMessage("[]")
		structRaw := json.RawMessage("[]")
		optLayout, figKind, ansSrc := "auto", "none", "none"
		if matchedSlot != nil && hasNonEmptyJSONArray(matchedSlot.Parts) {
			partsRaw = nonEmptyJSONArray(matchedSlot.Parts)
		} else if authPool != nil {
			partsRaw = nonEmptyJSONArray(authPool.Parts)
		}
		if unverifiedAI {
			partsRaw = stripPartsAnalysis(partsRaw)
		}
		if matchedSlot != nil && hasNonEmptyJSONArray(matchedSlot.OptionsJson) {
			optsRaw = nonEmptyJSONArray(matchedSlot.OptionsJson)
		} else if authPool != nil {
			optsRaw = nonEmptyJSONArray(authPool.OptionsJson)
		}
		if matchedSlot != nil && hasNonEmptyJSONArray(matchedSlot.StructuredOptions) {
			structRaw = nonEmptyJSONArray(matchedSlot.StructuredOptions)
		} else if authPool != nil {
			structRaw = nonEmptyJSONArray(authPool.StructuredOptions)
		}
		if matchedSlot != nil && matchedSlot.OptionLayout != "auto" {
			optLayout = matchedSlot.OptionLayout
		} else if authPool != nil {
			optLayout = authPool.OptionLayout
		}
		if matchedSlot != nil && matchedSlot.FigureKind != "none" {
			figKind = matchedSlot.FigureKind
		} else if authPool != nil {
			figKind = authPool.FigureKind
		}
		if matchedSlot != nil && matchedSlot.AnswerSource != "none" {
			ansSrc = matchedSlot.AnswerSource
		} else if authPool != nil {
			ansSrc = authPool.AnswerSource
		}

		var sliceURL *string
		var src *MistakeSource
		if authRec != nil {
			var pagePtr *int32
			if authRec.Page >= 1 {
				p := authRec.Page
				pagePtr = &p
			}
			src = &MistakeSource{
				BatchID: authRec.BatchID, BatchTitle: authRec.BatchTitle,
				SubmissionID: authRec.SubmissionID, SubmissionLabel: authRec.SubmissionLabel,
				QuestionResultID: authRec.QuestionResultID, QuestionNo: authRec.QuestionNo,
				Page: pagePtr, StudentID: authRec.StudentID,
			}
			if authRec.ClassID != nil && *authRec.ClassID != "" {
				src.ClassID = authRec.ClassID
				src.ClassName = derefStr(authRec.ClassName)
			}
			hasEvidence := (authRec.AnswerSliceKey != nil && *authRec.AnswerSliceKey != "") ||
				hasNonEmptyJSONArray(authRec.AnswerRegions) || authRec.AnchorY != nil
			if hasEvidence {
				ver := derefStr(authRec.AnswerSliceKey)
				if ver == "" {
					ver = formatTime(authRec.QrUpdatedAt)
				}
				u := "/api/results/" + url.PathEscape(authRec.QuestionResultID) + "/slice?v=" + url.QueryEscape(ver)
				sliceURL = &u
			}
		}

		var mm *MistakeMatchMeta
		if metaMap != nil {
			mm = metaMap[m.ID]
		}
		out = append(out, MistakeView{
			ID: m.ID, OwnerID: m.OwnerID, QuestionResultID: m.QuestionResultID, PaperQuestionID: effPQID,
			QuestionID: effQID, Title: m.Title, StemLatex: stemLatex, StudentWrongLatex: m.StudentWrongLatex,
			AnalysisLatex: analysisLatex, FigureSvg: figSvg, FigureImageKey: figImg, FigureMode: figMode,
			TopicIDs: parseStringsJSON(m.TopicIds), Favorite: m.Favorite, Mastered: m.Mastered,
			Corrections: parseCorrectionsJSON(m.Corrections), SimilarItems: nonEmptyJSONArray(m.SimilarItems),
			AttemptCount: m.AttemptCount, HistoryResultIDs: parseStringsJSON(m.HistoryResultIds),
			NormalizedText: normText, EmbeddingSpace: embSpace, HasEmbedding: hasEmb,
			CreatedAt: formatTime(m.CreatedAt), UpdatedAt: formatTime(m.UpdatedAt),
			Parts: partsRaw, OptionsJson: optsRaw, StructuredOptions: structRaw,
			OptionLayout: optLayout, FigureKind: figKind, AnswerSource: ansSrc,
			AnswerSliceURL: sliceURL, Source: src, MatchMeta: mm,
		})
	}
	return out, nil
}

func isUnverifiedAIQuestion(poolStatus, answerSource string) bool {
	if poolStatus != "" {
		return poolStatus != "verified" && answerSource != "official" && answerSource != "teacher"
	}
	return answerSource == "ai_generated" || answerSource == "ai_unverified"
}

func hasUnresolvedAnalysisWarning(analysis string, partsRaw []byte) bool {
	hasWarn := func(s string) bool {
		return strings.Contains(s, "冲突待核") || strings.Contains(s, "未经数值沙箱验证")
	}
	if hasWarn(analysis) {
		return true
	}
	if len(partsRaw) > 2 {
		var parts []struct {
			AnalysisLatex string `json:"analysisLatex"`
		}
		if json.Unmarshal(partsRaw, &parts) == nil {
			for _, p := range parts {
				if hasWarn(p.AnalysisLatex) {
					return true
				}
			}
		}
	}
	return false
}

func stripPartsAnalysis(raw json.RawMessage) json.RawMessage {
	arr := nonEmptyJSONArray(raw)
	if string(arr) == "[]" {
		return arr
	}
	var items []map[string]json.RawMessage
	if err := json.Unmarshal(arr, &items); err != nil || items == nil {
		return json.RawMessage("[]")
	}
	emptyStr := json.RawMessage(`""`)
	emptyArr := json.RawMessage(`[]`)
	for _, it := range items {
		it["analysisLatex"] = emptyStr
		if _, hasAns := it["answerLatex"]; hasAns {
			it["answerLatex"] = emptyStr
		}
		if _, hasRub := it["rubric"]; hasRub {
			it["rubric"] = emptyArr
		}
	}
	return mustJSON(items)
}
