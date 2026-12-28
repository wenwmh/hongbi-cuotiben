package extract

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/jpeg"
	"math"
	"strings"
	"time"

	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"golang.org/x/image/draw"
)

func resizeImageMaxEdgeJPEG(src image.Image, maxEdge, quality int) []byte {
	bounds := src.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if w <= 0 || h <= 0 {
		return nil
	}
	if maxEdge <= 0 {
		maxEdge = 1280
	}
	if quality <= 0 {
		quality = 86
	}
	outImg := src
	if w > maxEdge || h > maxEdge {
		scale := float64(maxEdge) / float64(max(w, h))
		nw := max(1, int(math.Round(float64(w)*scale)))
		nh := max(1, int(math.Round(float64(h)*scale)))
		dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
		draw.BiLinear.Scale(dst, dst.Bounds(), src, bounds, draw.Over, nil)
		outImg = dst
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, outImg, &jpeg.Options{Quality: quality}); err != nil {
		return nil
	}
	return buf.Bytes()
}

func resizeRawImageMaxEdge(raw []byte, maxEdge, quality int) ([]byte, string) {
	mime := assets.DetectServingMime(raw)
	if mime != "image/png" && mime != "image/webp" {
		mime = "image/jpeg"
	}
	img, err := assets.DecodeImageBounded(raw, assets.MaxDecodeImageDim, assets.MaxAuditImagePixels)
	if err != nil {
		return raw, mime
	}
	b := img.Bounds()
	if b.Dx() <= maxEdge && b.Dy() <= maxEdge {
		return raw, mime
	}
	if scaled := resizeImageMaxEdgeJPEG(img, maxEdge, quality); len(scaled) > 0 {
		return scaled, "image/jpeg"
	}
	return raw, mime
}

func cropImageInMemory(src image.Image, box [4]float64) []byte {
	bounds := src.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if w <= 0 || h <= 0 {
		return nil
	}
	x1 := bounds.Min.X + int(math.Floor(box[0]/1000.0*float64(w)))
	y1 := bounds.Min.Y + int(math.Floor(box[1]/1000.0*float64(h)))
	x2 := bounds.Min.X + int(math.Ceil(box[2]/1000.0*float64(w)))
	y2 := bounds.Min.Y + int(math.Ceil(box[3]/1000.0*float64(h)))
	x1 = max(bounds.Min.X, min(bounds.Max.X-1, x1))
	y1 = max(bounds.Min.Y, min(bounds.Max.Y-1, y1))
	x2 = max(x1+1, min(bounds.Max.X, x2))
	y2 = max(y1+1, min(bounds.Max.Y, y2))

	dst := image.NewRGBA(image.Rect(0, 0, x2-x1, y2-y1))
	for y := y1; y < y2; y++ {
		for x := x1; x < x2; x++ {
			dst.Set(x-x1, y-y1, src.At(x, y))
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 90}); err != nil {
		return nil
	}
	return buf.Bytes()
}

func (s *Service) findRecognizedDuplicates(ctx context.Context, ownerID, normText string, enabled bool) ([]map[string]any, []map[string]any) {
	simPQs := make([]map[string]any, 0)
	simMistakes := make([]map[string]any, 0)
	if !enabled || strings.TrimSpace(normText) == "" {
		return simPQs, simMistakes
	}
	space := ""
	if policy, err := agent.ReadPolicy(ctx, s.pool, s.box, ownerID, "paper_questions"); err == nil && policy.Space == agent.LocalEmbeddingSpace {
		space = policy.Space
	}
	vecLit := pgvector.NewVector(agent.LocalTextEmbedding1536(normText)).String()

	if pqRows, err := s.q.SearchSimilarPaperQuestionsByVector(ctx, sqlcgen.SearchSimilarPaperQuestionsByVectorParams{
		OwnerID: ownerID, Similarity: normText, Column3: vecLit, EmbeddingSpace: space, Limit: 3,
	}); err == nil {
		for _, r := range pqRows {
			score, tier := computeMatchScore(r.VecSim, r.KwSim, normText == r.NormalizedText)
			if score >= 55 && tier != "low" {
				simPQs = append(simPQs, map[string]any{
					"id": r.ID, "paperId": r.PaperID, "paperTitle": r.PaperTitle,
					"no": r.No, "stemLatex": r.StemLatex, "score": score, "matchLevel": tier,
				})
			}
		}
	}
	space = ""
	if policy, err := agent.ReadPolicy(ctx, s.pool, s.box, ownerID, "mistakes"); err == nil && policy.Space == agent.LocalEmbeddingSpace {
		space = policy.Space
	}
	if mRows, err := s.q.SearchSimilarMistakesByVector(ctx, sqlcgen.SearchSimilarMistakesByVectorParams{
		OwnerID: ownerID, Similarity: normText, Column3: vecLit, EmbeddingSpace: space, Limit: 3,
	}); err == nil {
		for _, r := range mRows {
			score, tier := computeMatchScore(r.VecSim, r.KwSim, normText == r.NormalizedText)
			if score >= 55 && tier != "low" {
				simMistakes = append(simMistakes, map[string]any{
					"id": r.ID, "title": r.Title, "stemLatex": r.StemLatex, "score": score, "matchLevel": tier,
				})
			}
		}
	}
	return simPQs, simMistakes
}

func (s *Service) synthesizeRecognizedOptionDiagrams(
	ctx context.Context,
	actorID string,
	modelCfg agent.ModelConfig,
	srcImg image.Image,
	rec *recognizedSingleQ,
	deadline time.Time,
) {
	for _, om := range rec.OptionFigures {
		if !IsProgrammaticDiagramKind(om.FigureKind) || time.Until(deadline) <= time.Second {
			continue
		}
		var loadRef func(context.Context) (*agent.PageImage, error)
		if om.FigureBBox != nil {
			box := *om.FigureBBox
			loadRef = func(_ context.Context) (*agent.PageImage, error) {
				cropped := cropImageInMemory(srcImg, box)
				if len(cropped) == 0 {
					return nil, nil
				}
				return &agent.PageImage{
					Page: 1, Data: base64.StdEncoding.EncodeToString(cropped),
					MimeType: "image/jpeg", Label: "选项局部配图参考",
				}, nil
			}
		}
		synth, _ := SynthesizeQuestionDiagram(ctx, SynthesizeDiagramInput{
			Engine: s.engine, Config: modelCfg, PyTools: s.py,
			StemLatex: rec.StemLatex + "\n选项 " + om.OptionKey, FigureKind: om.FigureKind,
			LoadReferenceImage: loadRef, MaxModelCalls: 1,
			AskTimeout: min(15*time.Second, max(3*time.Second, time.Until(deadline))),
			OnMeta: func(m agent.AIMeta) {
				if s.recordAuxUsage != nil {
					s.recordAuxUsage(actorID, m)
				}
			},
		})
		if synth == nil || synth.FigureSvg == "" {
			continue
		}
		svg := synth.FigureSvg
		if om.PartID != "" {
			for pIdx := range rec.Parts {
				if rec.Parts[pIdx].ID != om.PartID {
					continue
				}
				for oIdx := range rec.Parts[pIdx].StructuredOptions {
					if strings.EqualFold(rec.Parts[pIdx].StructuredOptions[oIdx].Key, om.OptionKey) {
						rec.Parts[pIdx].StructuredOptions[oIdx].FigureSvg = &svg
					}
				}
			}
		} else {
			for oIdx := range rec.StructuredOptions {
				if strings.EqualFold(rec.StructuredOptions[oIdx].Key, om.OptionKey) {
					rec.StructuredOptions[oIdx].FigureSvg = &svg
				}
			}
		}
	}
}

func computeMatchScore(vecSim, kwSim float64, identicalText bool) (int, string) {
	best := math.Max(vecSim, kwSim)
	if best < 0 {
		best = 0
	}
	if best > 1 {
		best = 1
	}
	score := int(math.Round(best * 100))
	switch {
	case score >= 92 && identicalText:
		return score, "exact"
	case score >= 75:
		return score, "high"
	case score >= 55:
		return score, "medium"
	default:
		return score, "low"
	}
}
