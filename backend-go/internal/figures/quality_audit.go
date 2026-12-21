package figures

import (
	"fmt"
	"image"
	"math"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
)

const (
	bboxFlushEpsilon       = 2.0
	optionOverlapIoUThresh = 0.15
	relativeInkLumaDelta   = 40.0
	relativeInkChromaDelta = 32.0
	tableFrameOuterRatio   = 0.75
	tableFrameInnerMax     = 0.22
	clipClusterMinPx       = 6
	clipClusterFlushMinPx  = 4
	clipDensityNormal      = 0.14
	clipDensityFlush       = 0.08
)

// SiblingRegionBBox represents an adjacent spatial region on the same document page for IoU audit.
type SiblingRegionBBox struct {
	SubKey   string
	BBoxNorm [4]float64
}

// OverlapFinding records one sibling option region whose IoU exceeds the overlap threshold.
type OverlapFinding struct {
	OtherSubKey string  `json:"otherSubKey"`
	IoU         float64 `json:"iou"`
}

// QualityAudit summarizes deterministic edge-clipping and option-overlap verification results.
type QualityAudit struct {
	VerificationStatus string             `json:"verificationStatus"`
	VerificationNote   string             `json:"verificationNote"`
	ClippedEdges       []string           `json:"clippedEdges"`
	EdgeDensities      map[string]float64 `json:"edgeDensities"`
	Overlaps           []OverlapFinding   `json:"overlaps"`
}

type edgeAnalysis struct {
	crossingRatio float64
	maxClusterPx  int
	totalCrossPx  int
	isTableFrame  bool
}

// AuditCroppedFigure runs deterministic quality checks on a freshly cropped figure:
//  1. Pixel-bomb guarded decode + relative paper P85/P90 background baseline +
//     outermost-1px inward-continuing stroke cluster detection -> clipped_warning
//  2. Same-page sibling option IoU (> 0.15) -> overlap_warning
//  3. Otherwise -> verified
func AuditCroppedFigure(
	croppedBytes []byte,
	bbox [4]float64,
	currentSubKey string,
	siblings []SiblingRegionBBox,
) QualityAudit {
	audit := QualityAudit{
		VerificationStatus: "verified",
		ClippedEdges:       []string{},
		EdgeDensities:      map[string]float64{"top": 0, "bottom": 0, "left": 0, "right": 0},
		Overlaps:           []OverlapFinding{},
	}

	if img, err := assets.DecodeImageBounded(croppedBytes, assets.MaxDecodeImageDim, assets.MaxAuditImagePixels); err == nil {
		bgLuma, bgChroma := estimatePaperBaseline(img)
		edges := analyzeAllEdges(img, bgLuma, bgChroma)

		flush := map[string]bool{
			"left":   bbox[0] <= bboxFlushEpsilon,
			"top":    bbox[1] <= bboxFlushEpsilon,
			"right":  bbox[2] >= 1000.0-bboxFlushEpsilon,
			"bottom": bbox[3] >= 1000.0-bboxFlushEpsilon,
		}
		for _, edge := range []string{"top", "bottom", "left", "right"} {
			ea := edges[edge]
			audit.EdgeDensities[edge] = ea.crossingRatio
			if ea.isTableFrame {
				continue
			}
			minCluster := clipClusterMinPx
			densThresh := clipDensityNormal
			if flush[edge] {
				minCluster = clipClusterFlushMinPx
				densThresh = clipDensityFlush
			}
			if ea.maxClusterPx >= minCluster || ea.crossingRatio >= densThresh {
				audit.ClippedEdges = append(audit.ClippedEdges, edge)
			}
		}
	}

	for _, sib := range siblings {
		if sib.SubKey == currentSubKey {
			continue
		}
		iou := ComputeBBoxIoU(bbox, sib.BBoxNorm)
		if iou > optionOverlapIoUThresh {
			audit.Overlaps = append(audit.Overlaps, OverlapFinding{
				OtherSubKey: sib.SubKey,
				IoU:         math.Round(iou*1000) / 1000,
			})
		}
	}

	var notes []string
	if len(audit.Overlaps) > 0 {
		audit.VerificationStatus = "overlap_warning"
		parts := make([]string, 0, len(audit.Overlaps))
		for _, ov := range audit.Overlaps {
			parts = append(parts, fmt.Sprintf("%s（IoU=%.1f%%）", ov.OtherSubKey, ov.IoU*100))
		}
		notes = append(notes, fmt.Sprintf("选区与相邻选项 %s 存在重叠，建议微调框选范围", strings.Join(parts, "、")))
	}
	if len(audit.ClippedEdges) > 0 {
		if audit.VerificationStatus == "verified" {
			audit.VerificationStatus = "clipped_warning"
		}
		labels := make([]string, 0, len(audit.ClippedEdges))
		for _, e := range audit.ClippedEdges {
			labels = append(labels, edgeLabelCN(e))
		}
		notes = append(notes, fmt.Sprintf("裁图%s存在疑似边缘截断风险，建议适当扩大选区", strings.Join(labels, "、")))
	}
	audit.VerificationNote = strings.Join(notes, "；")
	return audit
}

// ComputeBBoxIoU calculates exact 2D Intersection-over-Union for [x1, y1, x2, y2] boxes.
func ComputeBBoxIoU(a, b [4]float64) float64 {
	ix1 := math.Max(a[0], b[0])
	iy1 := math.Max(a[1], b[1])
	ix2 := math.Min(a[2], b[2])
	iy2 := math.Min(a[3], b[3])
	iw := math.Max(0, ix2-ix1)
	ih := math.Max(0, iy2-iy1)
	inter := iw * ih
	if inter <= 0 {
		return 0
	}
	areaA := math.Max(0, a[2]-a[0]) * math.Max(0, a[3]-a[1])
	areaB := math.Max(0, b[2]-b[0]) * math.Max(0, b[3]-b[1])
	union := areaA + areaB - inter
	if union <= 0 {
		return 0
	}
	return inter / union
}

func pixelLumaChroma(img image.Image, x, y int) (luma, chroma float64, opaque bool) {
	r16, g16, b16, a16 := img.At(x, y).RGBA()
	if a16 == 0 {
		return 255, 0, false
	}
	r := float64(r16 >> 8)
	g := float64(g16 >> 8)
	b := float64(b16 >> 8)
	luma = 0.299*r + 0.587*g + 0.114*b
	chroma = math.Max(r, math.Max(g, b)) - math.Min(r, math.Min(g, b))
	return luma, chroma, true
}

func estimatePaperBaseline(img image.Image) (bgLuma, bgChroma float64) {
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if w <= 0 || h <= 0 {
		return 255, 0
	}
	stepX := max(1, w/64)
	stepY := max(1, h/64)
	lumas := make([]float64, 0, 4096)
	chromas := make([]float64, 0, 4096)
	for y := bounds.Min.Y; y < bounds.Max.Y; y += stepY {
		for x := bounds.Min.X; x < bounds.Max.X; x += stepX {
			l, c, ok := pixelLumaChroma(img, x, y)
			if !ok {
				continue
			}
			lumas = append(lumas, l)
			chromas = append(chromas, c)
		}
	}
	if len(lumas) == 0 {
		return 255, 0
	}
	sort.Float64s(lumas)
	sort.Float64s(chromas)
	p88Idx := min(len(lumas)-1, int(float64(len(lumas))*0.88))
	bgLuma = lumas[p88Idx]
	if bgLuma < 120 {
		bgLuma = 200
	}
	medChromaIdx := len(chromas) / 2
	bgChroma = chromas[medChromaIdx]
	return bgLuma, bgChroma
}

func isRelativeInk(img image.Image, x, y int, bgLuma, bgChroma float64) bool {
	l, c, ok := pixelLumaChroma(img, x, y)
	if !ok {
		return false
	}
	if l < bgLuma-relativeInkLumaDelta {
		return true
	}
	if c > bgChroma+relativeInkChromaDelta && l < bgLuma-12.0 {
		return true
	}
	return false
}

func analyzeAllEdges(img image.Image, bgLuma, bgChroma float64) map[string]edgeAnalysis {
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	out := map[string]edgeAnalysis{"top": {}, "bottom": {}, "left": {}, "right": {}}
	if w < 4 || h < 4 {
		return out
	}
	out["top"] = analyzeOneEdge(w, func(i, d int) bool {
		return isRelativeInk(img, bounds.Min.X+i, bounds.Min.Y+d, bgLuma, bgChroma)
	})
	out["bottom"] = analyzeOneEdge(w, func(i, d int) bool {
		return isRelativeInk(img, bounds.Min.X+i, bounds.Max.Y-1-d, bgLuma, bgChroma)
	})
	out["left"] = analyzeOneEdge(h, func(i, d int) bool {
		return isRelativeInk(img, bounds.Min.X+d, bounds.Min.Y+i, bgLuma, bgChroma)
	})
	out["right"] = analyzeOneEdge(h, func(i, d int) bool {
		return isRelativeInk(img, bounds.Max.X-1-d, bounds.Min.Y+i, bgLuma, bgChroma)
	})
	return out
}

func analyzeOneEdge(length int, inkAt func(i, depth int) bool) edgeAnalysis {
	if length < 4 {
		return edgeAnalysis{}
	}
	outerInk := 0
	depth1Ink := 0
	depth2Ink := 0
	crossing := make([]bool, length)
	totalCross := 0

	for i := 0; i < length; i++ {
		d0 := inkAt(i, 0)
		d1 := inkAt(i, 1)
		d2 := inkAt(i, 2)
		if d0 {
			outerInk++
		}
		if d1 {
			depth1Ink++
		}
		if d2 {
			depth2Ink++
		}
		// Only count strokes touching the outermost 1px AND continuing inward.
		if d0 && (d1 || d2) {
			crossing[i] = true
			totalCross++
		}
	}

	outerRatio := float64(outerInk) / float64(length)
	inner1Ratio := float64(depth1Ink) / float64(length)
	inner2Ratio := float64(depth2Ink) / float64(length)

	// Exempt full-span 1-2px straight table/box outer frames (outer line continuous, interior clean).
	if outerRatio >= tableFrameOuterRatio && (inner1Ratio <= tableFrameInnerMax || inner2Ratio <= tableFrameInnerMax) {
		return edgeAnalysis{
			crossingRatio: math.Round(float64(totalCross)/float64(length)*10000) / 10000,
			isTableFrame:  true,
		}
	}

	// Measure largest contiguous crossing cluster (bridging 1px anti-aliasing gaps inside glyphs).
	maxCluster := 0
	curSpan := 0
	gap := 0
	for i := 0; i < length; i++ {
		if crossing[i] {
			if curSpan == 0 {
				curSpan = 1
			} else {
				curSpan += gap + 1
			}
			gap = 0
			if curSpan > maxCluster {
				maxCluster = curSpan
			}
		} else if curSpan > 0 {
			gap++
			if gap > 1 {
				curSpan = 0
				gap = 0
			}
		}
	}

	return edgeAnalysis{
		crossingRatio: math.Round(float64(totalCross)/float64(length)*10000) / 10000,
		maxClusterPx:  maxCluster,
		totalCrossPx:  totalCross,
	}
}

func edgeLabelCN(edge string) string {
	switch edge {
	case "top":
		return "上边缘"
	case "bottom":
		return "下边缘"
	case "left":
		return "左边缘"
	case "right":
		return "右边缘"
	default:
		return edge
	}
}
