package papers

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

func isValidQuestionKind(k string) bool {
	return k == "choice" || k == "boolean" || k == "fill" || k == "written"
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func nonNilRubric(in []RubricItem) []RubricItem {
	if in == nil {
		return []RubricItem{}
	}
	return in
}

func normalizeDiagramSpec(raw json.RawMessage) []byte {
	t := strings.TrimSpace(string(raw))
	if t == "" || t == "null" {
		return nil
	}
	return raw
}

func decodeInlineImage(b64 string) ([]byte, string, error) {
	cleaned := strings.ReplaceAll(strings.ReplaceAll(b64, "\n", ""), "\r", "")
	cleaned = strings.ReplaceAll(cleaned, " ", "")
	raw, err := base64.StdEncoding.DecodeString(cleaned)
	if err != nil || len(raw) < 12 || len(raw) > 6*1024*1024 {
		return nil, "", errBadRequest("图片大小无效，单张不能超过 6 MB")
	}
	m, _, ok := assets.SniffAllowedUpload(raw)
	if !ok || (m != "image/jpeg" && m != "image/png" && m != "image/webp") {
		return nil, "", errBadRequest("图片文件格式无效，仅支持 JPEG / PNG / WebP")
	}
	return raw, assets.DefaultExtForMime(m), nil
}

func buildNormalizedSearchText(stem string, optsJSON []string, structOpts []StructuredOption, parts []QuestionPart, kp []string) string {
	var pieces []string
	if strings.TrimSpace(stem) != "" {
		pieces = append(pieces, stem)
	}
	for _, s := range optsJSON {
		if strings.TrimSpace(s) != "" {
			pieces = append(pieces, s)
		}
	}
	for _, o := range structOpts {
		if strings.TrimSpace(o.ContentLatex) != "" {
			pieces = append(pieces, o.ContentLatex)
		}
	}
	for _, p := range parts {
		if strings.TrimSpace(p.StemLatex) != "" {
			pieces = append(pieces, p.StemLatex)
		}
		for _, o := range p.StructuredOptions {
			if strings.TrimSpace(o.ContentLatex) != "" {
				pieces = append(pieces, o.ContentLatex)
			}
		}
	}
	return NormalizeLatexForSearch(strings.Join(pieces, " "), kp)
}

func computeQuestionVersion(q sqlcgen.LockQuestionsByIDsRow) string {
	diag := json.RawMessage("null")
	if t := bytes.TrimSpace(q.DiagramSpec); len(t) > 0 && !bytes.Equal(t, []byte("null")) {
		var compact bytes.Buffer
		if json.Compact(&compact, t) == nil {
			diag = json.RawMessage(compact.Bytes())
		}
	}
	payload := struct {
		ID                 string             `json:"id"`
		OwnerID            string             `json:"ownerId"`
		PoolStatus         string             `json:"poolStatus"`
		Subject            string             `json:"subject"`
		Kind               string             `json:"kind"`
		DefaultMaxScore    float64            `json:"defaultMaxScore"`
		StemLatex          string             `json:"stemLatex"`
		OptionsJson        []string           `json:"optionsJson"`
		StructuredOptions  []StructuredOption `json:"structuredOptions"`
		OptionLayout       string             `json:"optionLayout"`
		Parts              []QuestionPart     `json:"parts"`
		AnswerLatex        string             `json:"answerLatex"`
		AnalysisLatex      string             `json:"analysisLatex"`
		AnswerSource       string             `json:"answerSource"`
		FigureKind         string             `json:"figureKind"`
		DiagramSpec        json.RawMessage    `json:"diagramSpec"`
		FigureSvg          *string            `json:"figureSvg"`
		FigureTikz         *string            `json:"figureTikz"`
		FigureCaption      *string            `json:"figureCaption"`
		FigureImageKey     *string            `json:"figureImageKey"`
		FigureMode         string             `json:"figureMode"`
		KnowledgePoints    []string           `json:"knowledgePoints"`
		Rubric             []RubricItem       `json:"rubric"`
		ContentFingerprint string             `json:"contentFingerprint"`
		VariantOfID        *string            `json:"variantOfId"`
		CreatedAt          string             `json:"createdAt"`
	}{
		ID: q.ID, OwnerID: q.OwnerID, PoolStatus: q.PoolStatus, Subject: q.Subject,
		Kind: q.Kind, DefaultMaxScore: q.DefaultMaxScore, StemLatex: q.StemLatex,
		OptionsJson: parseStringSlice(q.OptionsJson), StructuredOptions: parseStructuredOptions(q.StructuredOptions),
		OptionLayout: q.OptionLayout, Parts: parseQuestionParts(q.Parts),
		AnswerLatex: q.AnswerLatex, AnalysisLatex: q.AnalysisLatex, AnswerSource: q.AnswerSource,
		FigureKind: q.FigureKind, DiagramSpec: diag, FigureSvg: q.FigureSvg, FigureTikz: q.FigureTikz,
		FigureCaption: q.FigureCaption, FigureImageKey: q.FigureImageKey, FigureMode: q.FigureMode,
		KnowledgePoints: parseStringSlice(q.KnowledgePoints), Rubric: parseRubricItems(q.Rubric),
		ContentFingerprint: q.ContentFingerprint, VariantOfID: q.VariantOfID, CreatedAt: formatTime(q.CreatedAt),
	}
	raw := marshalNoEscapeHTML(payload)
	return sha256Hex(string(raw))
}

func resolvePatchOptionsInput(
	nextKind string,
	patchStruct *[]StructuredOption,
	patchJSON *[]string,
	patchLayout *string,
	liveStruct []StructuredOption,
	liveJSON []string,
	liveLayout string,
	hasFigure bool,
) ([]StructuredOption, []string, string, error) {
	if nextKind != "choice" {
		return []StructuredOption{}, []string{}, "auto", nil
	}
	if patchStruct != nil && patchJSON != nil && len(*patchStruct) > 0 && len(*patchJSON) > 0 {
		_, _, parsedJ, _ := NormalizeChoiceOptions("choice", "x", *patchJSON, nil, derefStr(patchLayout), hasFigure)
		if len(parsedJ) != len(*patchStruct) {
			return nil, nil, "", errBadRequest("optionsJson 与 structuredOptions 内容不一致，请仅提交其中一个权威字段或保持两者一致")
		}
		for i := range parsedJ {
			if strings.ToUpper(parsedJ[i].Key) != strings.ToUpper(strings.TrimSpace((*patchStruct)[i].Key)) ||
				strings.TrimSpace(parsedJ[i].ContentLatex) != strings.TrimSpace((*patchStruct)[i].ContentLatex) {
				return nil, nil, "", errBadRequest("optionsJson 与 structuredOptions 内容不一致，请仅提交其中一个权威字段或保持两者一致")
			}
		}
	}
	var resStruct []StructuredOption
	var resJSON []string
	if patchStruct != nil {
		resStruct = *patchStruct
	} else if patchJSON != nil {
		liveHasFig := false
		for _, o := range liveStruct {
			if derefStr(o.FigureSvg) != "" || derefStr(o.FigureImageKey) != "" {
				liveHasFig = true
				break
			}
		}
		if liveHasFig && len(*patchJSON) > 0 {
			_, _, parsed, _ := NormalizeChoiceOptions("choice", "x", *patchJSON, nil, "auto", false)
			liveMap := make(map[string]StructuredOption, len(liveStruct))
			for _, o := range liveStruct {
				liveMap[strings.ToUpper(strings.TrimSpace(o.Key))] = o
			}
			for i := range parsed {
				if prev, ok := liveMap[strings.ToUpper(strings.TrimSpace(parsed[i].Key))]; ok {
					parsed[i].FigureSvg = prev.FigureSvg
					parsed[i].FigureImageKey = prev.FigureImageKey
				}
			}
			resStruct = parsed
		} else {
			resJSON = *patchJSON
		}
	} else {
		resStruct = liveStruct
		resJSON = liveJSON
	}
	_, _, probe, _ := NormalizeChoiceOptions("choice", "x", resJSON, resStruct, "auto", false)
	hasSubstantive := false
	for _, o := range probe {
		if strings.TrimSpace(o.ContentLatex) != "" || o.FigureSvg != nil || o.FigureImageKey != nil {
			hasSubstantive = true
			break
		}
	}
	if patchLayout != nil && *patchLayout == "in_stem_figure" && hasSubstantive {
		return nil, nil, "", errBadRequest("题图内嵌选项模式（in_stem_figure）不支持同时提交文字或独立配图选项")
	}
	layout := liveLayout
	if patchLayout != nil {
		layout = *patchLayout
	} else if liveLayout == "in_stem_figure" && hasSubstantive {
		layout = "auto"
	}
	if layout == "" {
		layout = "auto"
	}
	return resStruct, resJSON, layout, nil
}

func findOrCreatePoolQuestionPrelockedTx(
	ctx context.Context, qtx *sqlcgen.Queries,
	ownerID, subject, sourceKind, kind string, maxScore float64,
	stemLatex string, optsJSON []string, structOpts []StructuredOption, optLayout string, parts []QuestionPart,
	answerLatex, analysisLatex, answerSource, figureKind string, diagramSpec []byte,
	figSvg, figTikz, figCap, figImgKey *string, figMode string, kp []string, rubric []RubricItem,
	fp, normText, embVec, embSpace string, at time.Time,
	trust editedTrustFields,
	prelocked map[string]sqlcgen.LockQuestionsByIDsRow,
) (sqlcgen.LockQuestionsByIDsRow, bool, error) {
	partsNonNil := nonNilParts(parts)
	mw := normalizeMathWitnessStatus(trust.mathWitnessStatus)
	isPlaceholder := trust.isPlaceholderStem || domainpolicy.HasPlaceholderStem(stemLatex, "", mustJSON(partsNonNil))
	poolStatus := resolvePaperPoolStatus(paperPoolStatusInput{
		SourceKind:        sourceKind,
		StemLatex:         stemLatex,
		OptionLayout:      optLayout,
		AnalysisLatex:     analysisLatex,
		AnswerSource:      answerSource,
		FigureKind:        figureKind,
		FigureImageKey:    figImgKey,
		FigureSvg:         figSvg,
		FigureTikz:        figTikz,
		ReviewedSvgHash:   trust.reviewedSvgHash,
		HasDiagramSpec:    hasNonNullJSON(diagramSpec),
		HasAnswerConflict: trust.hasAnswerConflict,
		MathWitnessStatus: mw,
		StructuredOpts:    structOpts,
		Parts:             partsNonNil,
	})
	if fp != "" && poolStatus == "verified" {
		var candIDs []string
		for id, c := range prelocked {
			if c.OwnerID == ownerID && c.PoolStatus == "verified" && c.ContentFingerprint == fp &&
				derefStr(c.FigureImageKey) == derefStr(figImgKey) &&
				derefStr(c.FigureSvg) == derefStr(figSvg) &&
				derefStr(c.FigureTikz) == derefStr(figTikz) {
				candIDs = append(candIDs, id)
			}
		}
		candIDs = uniqueNonEmptySorted(candIDs)
		if len(candIDs) > 0 {
			c := prelocked[candIDs[0]]
			c.UsageCount++
			c.UpdatedAt = nextUpdatedAt(at, c.UpdatedAt)
			if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
				ID: c.ID, UsageCount: c.UsageCount, UpdatedAt: c.UpdatedAt,
			}); err != nil {
				return sqlcgen.LockQuestionsByIDsRow{}, false, err
			}
			prelocked[c.ID] = c
			return c, true, nil
		}
	}
	created, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
		ID: uuid.NewString(), OwnerID: ownerID, PoolStatus: poolStatus, Subject: subject,
		Kind: kind, DefaultMaxScore: maxScore, StemLatex: stemLatex,
		OptionsJson: mustJSON(optsJSON), StructuredOptions: mustJSON(structOpts), OptionLayout: optLayout,
		Parts: mustJSON(partsNonNil), AnswerLatex: answerLatex, AnalysisLatex: analysisLatex,
		AnswerSource: answerSource, FigureKind: figureKind, DiagramSpec: diagramSpec,
		FigureSvg: figSvg, FigureTikz: figTikz, FigureCaption: figCap, FigureImageKey: figImgKey,
		FigureMode: figMode, KnowledgePoints: mustJSON(nonNilStrings(kp)), Rubric: mustJSON(nonNilRubric(rubric)),
		ContentFingerprint: fp, VariantOfID: nil, UsageCount: 1, NormalizedText: normText,
		Column28: embVec, EmbeddingSpace: embSpace, CreatedAt: at, UpdatedAt: at, Column32: false,
		Difficulty: trust.difficulty, AssessmentSource: trust.assessmentSource,
		ReviewedSvgHash: trust.reviewedSvgHash, HasAnswerConflict: trust.hasAnswerConflict,
		Column37: mw, IsPlaceholderStem: isPlaceholder, Column39: nonEmptyJSONArray(trust.mergeDiagnostics),
	})
	if err != nil {
		return sqlcgen.LockQuestionsByIDsRow{}, false, err
	}
	row := upsertedQuestionToLockRow(created)
	prelocked[row.ID] = row
	return row, false, nil
}

func upsertedQuestionToLockRow(u sqlcgen.UpsertQuestionRow) sqlcgen.LockQuestionsByIDsRow {
	return sqlcgen.LockQuestionsByIDsRow{
		ID: u.ID, OwnerID: u.OwnerID, PoolStatus: u.PoolStatus, Subject: u.Subject,
		Kind: u.Kind, DefaultMaxScore: u.DefaultMaxScore, StemLatex: u.StemLatex,
		OptionsJson: u.OptionsJson, StructuredOptions: u.StructuredOptions, OptionLayout: u.OptionLayout,
		Parts: u.Parts, AnswerLatex: u.AnswerLatex, AnalysisLatex: u.AnalysisLatex, AnswerSource: u.AnswerSource,
		FigureKind: u.FigureKind, DiagramSpec: u.DiagramSpec, FigureSvg: u.FigureSvg, FigureTikz: u.FigureTikz,
		FigureCaption: u.FigureCaption, FigureImageKey: u.FigureImageKey, FigureMode: u.FigureMode,
		KnowledgePoints: u.KnowledgePoints, Rubric: u.Rubric, ContentFingerprint: u.ContentFingerprint,
		VariantOfID: u.VariantOfID, UsageCount: u.UsageCount, NormalizedText: u.NormalizedText,
		HasEmbedding: u.HasEmbedding, EmbeddingSpace: u.EmbeddingSpace, CreatedAt: u.CreatedAt, UpdatedAt: u.UpdatedAt,
		Difficulty: u.Difficulty, AssessmentSource: u.AssessmentSource, ReviewedSvgHash: u.ReviewedSvgHash,
		HasAnswerConflict: u.HasAnswerConflict, MathWitnessStatus: u.MathWitnessStatus,
		IsPlaceholderStem: u.IsPlaceholderStem, MergeDiagnostics: u.MergeDiagnostics,
	}
}
