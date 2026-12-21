package figures

import (
	"bytes"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"strings"
)

const (
	borderBandPx            = 3
	edgeInkDensityThreshold = 0.18
	edgeFlushInkThreshold   = 0.10
	bboxFlushEpsilon        = 2.0
	optionOverlapIoUThresh  = 0.15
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

// AuditCroppedFigure runs deterministic quality checks on a freshly cropped figure:
//  1. 3px border non-white pixel density + bbox page-edge flush check -> clipped_warning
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

	// 1. Edge clipping analysis on decoded raster image
	if img, _, err := image.Decode(bytes.NewReader(croppedBytes)); err == nil {
		densities := computeBorderInkDensities(img, borderBandPx)
		audit.EdgeDensities = densities

		flush := map[string]bool{
			"left":   bbox[0] <= bboxFlushEpsilon,
			"top":    bbox[1] <= bboxFlushEpsilon,
			"right":  bbox[2] >= 1000.0-bboxFlushEpsilon,
			"bottom": bbox[3] >= 1000.0-bboxFlushEpsilon,
		}
		for _, edge := range []string{"top", "bottom", "left", "right"} {
			thresh := edgeInkDensityThreshold
			if flush[edge] {
				thresh = edgeFlushInkThreshold
			}
			if densities[edge] >= thresh {
				audit.ClippedEdges = append(audit.ClippedEdges, edge)
			}
		}
	}

	// 2. Sibling option overlap detection (IoU > 0.15)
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

	// 3. Assemble verification status and user-facing Chinese note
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

func computeBorderInkDensities(img image.Image, bandPx int) map[string]float64 {
	bounds := img.Bounds()
	w := bounds.Dx()
	h := bounds.Dy()
	out := map[string]float64{"top": 0, "bottom": 0, "left": 0, "right": 0}
	if w < 4 || h < 4 {
		return out
	}
	bandY := min(bandPx, h/2)
	bandX := min(bandPx, w/2)

	out["top"] = regionInkDensity(img, bounds.Min.X, bounds.Min.Y, bounds.Max.X, bounds.Min.Y+bandY)
	out["bottom"] = regionInkDensity(img, bounds.Min.X, bounds.Max.Y-bandY, bounds.Max.X, bounds.Max.Y)
	out["left"] = regionInkDensity(img, bounds.Min.X, bounds.Min.Y, bounds.Min.X+bandX, bounds.Max.Y)
	out["right"] = regionInkDensity(img, bounds.Max.X-bandX, bounds.Min.Y, bounds.Max.X, bounds.Max.Y)
	return out
}

func regionInkDensity(img image.Image, x0, y0, x1, y1 int) float64 {
	total := 0
	ink := 0
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			total++
			r16, g16, b16, a16 := img.At(x, y).RGBA()
			if a16 == 0 {
				continue
			}
			r := float64(r16 >> 8)
			g := float64(g16 >> 8)
			b := float64(b16 >> 8)
			luma := 0.299*r + 0.587*g + 0.114*b
			chroma := math.Max(r, math.Max(g, b)) - math.Min(r, math.Min(g, b))
			if luma < 235.0 || chroma > 22.0 {
				ink++
			}
		}
	}
	if total == 0 {
		return 0
	}
	return math.Round(float64(ink)/float64(total)*10000) / 10000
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
