package figures

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strings"
	"unicode"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
)

// StrictBBox enforces exact 4-element numeric tuple during JSON decoding (matching Zod z.tuple).
type StrictBBox [4]float64

func (b *StrictBBox) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null bbox")
	}
	var raw []float64
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return err
	}
	if len(raw) != 4 {
		return errors.New("bbox must have exactly 4 coordinates")
	}
	for i, v := range raw {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return errors.New("non-finite bbox coordinate")
		}
		b[i] = v
	}
	return nil
}

// StructuredOption matches @hongbi/schema StructuredOption JSONB schema.
type StructuredOption struct {
	Key            string  `json:"key"`
	ContentLatex   string  `json:"contentLatex"`
	FigureSvg      *string `json:"figureSvg"`
	FigureImageKey *string `json:"figureImageKey"`
}

// QuestionPart strictly matches @hongbi/schema questionPart = z.strictObject({...}).
// No omitempty on required fields (preserving maxScore: 0!) and NO unknown fields.
type QuestionPart struct {
	FigureKind        string             `json:"figureKind,omitempty"`
	ID                string             `json:"id"`
	PartNo            string             `json:"partNo"`
	Kind              string             `json:"kind"`
	MaxScore          float64            `json:"maxScore"`
	StemLatex         string             `json:"stemLatex"`
	StructuredOptions []StructuredOption `json:"structuredOptions"`
	OptionLayout      string             `json:"optionLayout"`
	AnswerLatex       string             `json:"answerLatex"`
	AnalysisLatex     string             `json:"analysisLatex"`
	Rubric            json.RawMessage    `json:"rubric"`
	FigureSvg         *string            `json:"figureSvg"`
	FigureImageKey    *string            `json:"figureImageKey"`
}

// SourceFile matches papers.source_files JSONB item.
type SourceFile struct {
	Key   string `json:"key"`
	Mime  string `json:"mime"`
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
}

// DocumentPageView matches @hongbi/schema DocumentPage response shape.
type DocumentPageView struct {
	ID               string    `json:"id"`
	OwnerType        string    `json:"ownerType"`
	OwnerID          string    `json:"ownerId"`
	PageSetID        string    `json:"pageSetId"`
	PageIndex        int32     `json:"pageIndex"`
	SourceFileIndex  int32     `json:"sourceFileIndex"`
	SourcePageNo     int32     `json:"sourcePageNo"`
	PrintedPageLabel string    `json:"printedPageLabel"`
	WidthPx          int32     `json:"widthPx"`
	HeightPx         int32     `json:"heightPx"`
	RotationDeg      int16     `json:"rotationDeg"`
	PDFMatrix        []float64 `json:"pdfMatrix"`
	FullImageKey     string    `json:"fullImageKey"`
	PreviewImageKey  string    `json:"previewImageKey"`
	CreatedAt        string    `json:"createdAt"`
}

// SpatialRegionView matches @hongbi/schema SpatialRegion response shape with optional page context.
type SpatialRegionView struct {
	ID                 string     `json:"id"`
	DocumentPageID     string     `json:"documentPageId"`
	TargetType         string     `json:"targetType"`
	TargetID           string     `json:"targetId"`
	SubKey             string     `json:"subKey"`
	BBoxNorm           [4]float64 `json:"bboxNorm"`
	RawReportedPage    *int32     `json:"rawReportedPage"`
	CropImageKey       *string    `json:"cropImageKey"`
	CropMode           string     `json:"cropMode"`
	Origin             string     `json:"origin"`
	VerificationStatus string     `json:"verificationStatus"`
	VerificationNote   string     `json:"verificationNote"`
	DiagramIRVersion   *string    `json:"diagramIrVersion"`
	RedrawQualityScore *float32   `json:"redrawQualityScore"`
	CreatedAt          string     `json:"createdAt"`
	UpdatedAt          string     `json:"updatedAt"`
	PageIndex          int32      `json:"pageIndex,omitempty"`
	PageWidthPx        int32      `json:"pageWidthPx,omitempty"`
	PageHeightPx       int32      `json:"pageHeightPx,omitempty"`
	PageFullKey        string     `json:"pageFullKey,omitempty"`
	PagePreviewKey     string     `json:"pagePreviewKey,omitempty"`
}

// PaperQuestionView matches stripEmbedding(PaperQuestion) returned by Node API.
type PaperQuestionView struct {
	ID                string                          `json:"id"`
	PaperID           string                          `json:"paperId"`
	OwnerID           string                          `json:"ownerId"`
	QuestionID        *string                         `json:"questionId"`
	OrderIndex        int32                           `json:"orderIndex"`
	SourcePage        *int                            `json:"sourcePage,omitempty"`
	PoolStatus        string                          `json:"poolStatus,omitempty"`
	Readiness         *domainpolicy.QuestionReadiness `json:"readiness,omitempty"`
	No                string                          `json:"no"`
	Kind              string                          `json:"kind"`
	MaxScore          float64                         `json:"maxScore"`
	StemLatex         string                          `json:"stemLatex"`
	OptionsJson       []string                        `json:"optionsJson"`
	StructuredOptions []StructuredOption              `json:"structuredOptions"`
	OptionLayout      string                          `json:"optionLayout"`
	Parts             []QuestionPart                  `json:"parts"`
	AnswerLatex       string                          `json:"answerLatex"`
	AnalysisLatex     string                          `json:"analysisLatex"`
	AnswerSource      string                          `json:"answerSource"`
	FigureKind        string                          `json:"figureKind"`
	DiagramSpec       json.RawMessage                 `json:"diagramSpec"`
	FigureSvg         *string                         `json:"figureSvg"`
	FigureTikz        *string                         `json:"figureTikz"`
	FigureCaption     *string                         `json:"figureCaption"`
	FigureImageKey    *string                         `json:"figureImageKey"`
	FigureMode        string                          `json:"figureMode"`
	KnowledgePoints   []string                        `json:"knowledgePoints"`
	Rubric            json.RawMessage                 `json:"rubric"`
	NormalizedText    string                          `json:"normalizedText"`
	EmbeddingSpace    string                          `json:"embeddingSpace"`
	HasFigureImage    bool                            `json:"hasFigureImage"`
	HasEmbedding      bool                            `json:"hasEmbedding"`
	CreatedAt         string                          `json:"createdAt"`
	UpdatedAt         string                          `json:"updatedAt"`
	SpatialRegion     *SpatialRegionView              `json:"spatialRegion,omitempty"`
	QualityAudit      *QualityAudit                   `json:"qualityAudit,omitempty"`
}

var optionLineRe = regexp.MustCompile(`^\s*(?:\(?([A-HＡ-Ｈ])\)?)\s*(?:[.．、:：)）]\s*|\s+)(.*)$`)

// NormalizeOptionKey mirrors apps/api/src/option-figures.ts normalizeOptionKey.
func NormalizeOptionKey(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		switch {
		case r >= 0xFF21 && r <= 0xFF3A:
			b.WriteRune(r - 0xFEE0)
		case r >= 0xFF41 && r <= 0xFF5A:
			b.WriteRune(r - 0xFEE0)
		default:
			b.WriteRune(r)
		}
	}
	s := strings.TrimLeft(b.String(), "(（ \t\r\n")
	s = strings.TrimRight(s, ".．、:：)） \t\r\n")
	return strings.ToUpper(s)
}

func validateOptionKeyParam(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len([]rune(trimmed)) > 16 || strings.ContainsRune(trimmed, 0) || strings.ContainsAny(trimmed, `/\`) {
		return "", assets.ErrBadRequest("选项标识无效")
	}
	norm := NormalizeOptionKey(trimmed)
	if norm == "" {
		return "", assets.ErrBadRequest("选项标识无效")
	}
	return norm, nil
}

func validateBBox(bbox *StrictBBox) error {
	if bbox == nil {
		return assets.ErrBadRequest("数据校验失败")
	}
	x1, y1, x2, y2 := bbox[0], bbox[1], bbox[2], bbox[3]
	for _, v := range bbox {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 1000 {
			return assets.ErrBadRequest("裁剪框坐标无效")
		}
	}
	if x2 <= x1+10 || y2 <= y1+10 {
		return assets.ErrBadRequest("裁剪框宽高过小")
	}
	return nil
}

// DocumentPageIDFor matches apps/worker/src/spatialProvenance.ts documentPageIdFor.
func DocumentPageIDFor(ownerType, ownerID, pageSetID string, pageIndex int32) string {
	return "dp_" + shortSHA(ownerType, ownerID, pageSetID, itoa32(pageIndex))
}

// SpatialRegionIDFor matches apps/worker/src/spatialProvenance.ts spatialRegionIdFor.
func SpatialRegionIDFor(targetType, targetID, subKey string) string {
	return "sr_" + shortSHA(targetType, targetID, subKey)
}

func shortSHA(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x1f")))
	return hex.EncodeToString(sum[:])[:32]
}

func itoa32(v int32) string {
	if v == 0 {
		return "0"
	}
	var buf [12]byte
	i := len(buf)
	neg := v < 0
	u := uint32(v)
	if neg {
		u = uint32(-v)
	}
	for u > 0 {
		i--
		buf[i] = byte('0' + u%10)
		u /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func safeAlnumOption(normKey string) string {
	var b strings.Builder
	for _, r := range normKey {
		if unicode.IsLetter(r) && r < 128 || unicode.IsDigit(r) && r < 128 {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "opt"
	}
	return b.String()
}

func parseStructuredOptions(raw []byte) []StructuredOption {
	if len(raw) == 0 {
		return []StructuredOption{}
	}
	var out []StructuredOption
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []StructuredOption{}
	}
	return out
}

func parseStringSlice(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func parseParts(raw []byte) []QuestionPart {
	if len(raw) == 0 {
		return []QuestionPart{}
	}
	var out []QuestionPart
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []QuestionPart{}
	}
	for i := range out {
		if out[i].StructuredOptions == nil {
			out[i].StructuredOptions = []StructuredOption{}
		}
		if strings.TrimSpace(out[i].OptionLayout) == "" {
			out[i].OptionLayout = "auto"
		}
		trimmedRubric := bytes.TrimSpace(out[i].Rubric)
		if len(trimmedRubric) == 0 || bytes.Equal(trimmedRubric, []byte("null")) {
			out[i].Rubric = json.RawMessage("[]")
		}
	}
	return out
}

func parseBBoxJSON(raw []byte) [4]float64 {
	var out [4]float64
	_ = json.Unmarshal(raw, &out)
	return out
}

func findOptionFigureKey(structRaw, partsRaw []byte, optionKey, partID string) string {
	normKey := NormalizeOptionKey(optionKey)
	if normKey == "" {
		return ""
	}
	if partID != "" {
		for _, p := range parseParts(partsRaw) {
			if p.ID == partID {
				for _, o := range p.StructuredOptions {
					if NormalizeOptionKey(o.Key) == normKey && o.FigureImageKey != nil {
						return strings.TrimSpace(*o.FigureImageKey)
					}
				}
				return ""
			}
		}
		return ""
	}
	for _, o := range parseStructuredOptions(structRaw) {
		if NormalizeOptionKey(o.Key) == normKey && o.FigureImageKey != nil {
			return strings.TrimSpace(*o.FigureImageKey)
		}
	}
	return ""
}

func pageKey(ownerType, ownerID string, pageNum int, resolution string) string {
	return assets.PageKey(ownerType, ownerID, pageNum, resolution)
}

func toDocumentPageView(p sqlcgen.DocumentPage) DocumentPageView {
	var mat []float64
	if len(p.PdfMatrix) > 0 {
		_ = json.Unmarshal(p.PdfMatrix, &mat)
	}
	return DocumentPageView{
		ID: p.ID, OwnerType: p.OwnerType, OwnerID: p.OwnerID, PageSetID: p.PageSetID,
		PageIndex: p.PageIndex, SourceFileIndex: p.SourceFileIndex, SourcePageNo: p.SourcePageNo,
		PrintedPageLabel: p.PrintedPageLabel, WidthPx: p.WidthPx, HeightPx: p.HeightPx,
		RotationDeg: p.RotationDeg, PDFMatrix: mat, FullImageKey: p.FullImageKey,
		PreviewImageKey: p.PreviewImageKey, CreatedAt: assets.FormatTime(p.CreatedAt),
	}
}

func toSpatialRegionView(r sqlcgen.SpatialRegion) SpatialRegionView {
	return SpatialRegionView{
		ID: r.ID, DocumentPageID: r.DocumentPageID, TargetType: r.TargetType,
		TargetID: r.TargetID, SubKey: r.SubKey, BBoxNorm: parseBBoxJSON(r.BboxNorm),
		RawReportedPage: r.RawReportedPage, CropImageKey: r.CropImageKey, CropMode: r.CropMode,
		Origin: r.Origin, VerificationStatus: r.VerificationStatus, VerificationNote: r.VerificationNote,
		DiagramIRVersion: r.DiagramIrVersion, RedrawQualityScore: r.RedrawQualityScore,
		CreatedAt: assets.FormatTime(r.CreatedAt), UpdatedAt: assets.FormatTime(r.UpdatedAt),
	}
}

func toPaperQuestionView(pq sqlcgen.GetPaperQuestionViewRowRow, sr *SpatialRegionView, qa *QualityAudit) PaperQuestionView {
	hasFig := pq.FigureImageKey != nil && strings.TrimSpace(*pq.FigureImageKey) != ""
	var diag json.RawMessage
	if len(pq.DiagramSpec) > 0 {
		diag = pq.DiagramSpec
	}
	rubric := json.RawMessage("[]")
	if len(pq.Rubric) > 0 {
		rubric = pq.Rubric
	}
	qid := pq.QuestionID
	var srcPage *int
	if pq.SourcePage != nil && *pq.SourcePage >= 1 {
		sp := int(*pq.SourcePage)
		srcPage = &sp
	}
	readiness := ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:            pq.PoolStatus,
		AnswerSource:          pq.AnswerSource,
		StemLatex:             pq.StemLatex,
		DisplayNo:             pq.No,
		AnalysisLatex:         pq.AnalysisLatex,
		PartsJSON:             pq.Parts,
		StructuredOptionsJSON: pq.StructuredOptions,
		FigureKind:            pq.FigureKind,
		FigureSvg:             derefTrim(pq.FigureSvg),
		FigureImageKey:        derefTrim(pq.FigureImageKey),
		ReviewedSvgHash:       pq.ReviewedSvgHash,
		HasAnswerConflict:     pq.HasAnswerConflict,
		MathWitnessStatus:     pq.MathWitnessStatus,
		IsPlaceholderStem:     pq.IsPlaceholderStem,
	})
	return PaperQuestionView{
		ID: pq.ID, PaperID: pq.PaperID, OwnerID: pq.OwnerID, QuestionID: &qid,
		OrderIndex: pq.OrderIndex, SourcePage: srcPage, PoolStatus: pq.PoolStatus, Readiness: readiness,
		No: pq.No, Kind: pq.Kind, MaxScore: pq.MaxScore,
		StemLatex: pq.StemLatex, OptionsJson: parseStringSlice(pq.OptionsJson),
		StructuredOptions: parseStructuredOptions(pq.StructuredOptions), OptionLayout: pq.OptionLayout,
		Parts: parseParts(pq.Parts), AnswerLatex: pq.AnswerLatex, AnalysisLatex: pq.AnalysisLatex,
		AnswerSource: pq.AnswerSource, FigureKind: pq.FigureKind, DiagramSpec: diag,
		FigureSvg: pq.FigureSvg, FigureTikz: pq.FigureTikz, FigureCaption: pq.FigureCaption,
		FigureImageKey: pq.FigureImageKey, FigureMode: pq.FigureMode,
		KnowledgePoints: parseStringSlice(pq.KnowledgePoints), Rubric: rubric,
		NormalizedText: pq.NormalizedText, EmbeddingSpace: pq.EmbeddingSpace,
		HasFigureImage: hasFig, HasEmbedding: pq.HasEmbedding != nil && *pq.HasEmbedding,
		CreatedAt: assets.FormatTime(pq.CreatedAt), UpdatedAt: assets.FormatTime(pq.UpdatedAt),
		SpatialRegion: sr, QualityAudit: qa,
	}
}
