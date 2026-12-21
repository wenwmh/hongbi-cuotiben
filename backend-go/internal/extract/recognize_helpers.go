package extract

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"math"
	"strings"

	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
)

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
	vecLit := pgvector.NewVector(agent.LocalTextEmbedding1536(normText)).String()

	if pqRows, err := s.q.SearchSimilarPaperQuestionsByVector(ctx, sqlcgen.SearchSimilarPaperQuestionsByVectorParams{
		OwnerID: ownerID, Similarity: normText, Column3: vecLit, EmbeddingSpace: agent.LocalEmbeddingSpace, Limit: 3,
	}); err == nil {
		for _, r := range pqRows {
			score, tier := computeMatchScore(r.VecSim, r.KwSim)
			if score >= 55 && tier != "low" {
				simPQs = append(simPQs, map[string]any{
					"id": r.ID, "paperId": r.PaperID, "paperTitle": r.PaperTitle,
					"no": r.No, "stemLatex": r.StemLatex, "score": score, "matchLevel": tier,
				})
			}
		}
	}
	if mRows, err := s.q.SearchSimilarMistakesByVector(ctx, sqlcgen.SearchSimilarMistakesByVectorParams{
		OwnerID: ownerID, Similarity: normText, Column3: vecLit, EmbeddingSpace: agent.LocalEmbeddingSpace, Limit: 3,
	}); err == nil {
		for _, r := range mRows {
			score, tier := computeMatchScore(r.VecSim, r.KwSim)
			if score >= 55 && tier != "low" {
				simMistakes = append(simMistakes, map[string]any{
					"id": r.ID, "title": r.Title, "stemLatex": r.StemLatex, "score": score, "matchLevel": tier,
				})
			}
		}
	}
	return simPQs, simMistakes
}

func computeMatchScore(vecSim, kwSim float64) (int, string) {
	best := math.Max(vecSim, kwSim)
	if best < 0 {
		best = 0
	}
	if best > 1 {
		best = 1
	}
	score := int(math.Round(best * 100))
	switch {
	case score >= 92:
		return score, "exact"
	case score >= 75:
		return score, "high"
	case score >= 55:
		return score, "medium"
	default:
		return score, "low"
	}
}
