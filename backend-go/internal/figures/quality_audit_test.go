package figures

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"testing"
)

func makeTestPNG(t *testing.T, w, h int, paint func(img *image.RGBA)) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{255, 255, 255, 255})
		}
	}
	if paint != nil {
		paint(img)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestAuditCroppedFigure_CleanVerified(t *testing.T) {
	// Dark circle/box centered well away from borders
	imgBytes := makeTestPNG(t, 100, 100, func(img *image.RGBA) {
		for y := 25; y < 75; y++ {
			for x := 25; x < 75; x++ {
				img.Set(x, y, color.RGBA{20, 20, 20, 255})
			}
		}
	})
	siblings := []SiblingRegionBBox{
		{SubKey: "B", BBoxNorm: [4]float64{520, 100, 900, 300}},
	}
	audit := AuditCroppedFigure(imgBytes, [4]float64{100, 100, 480, 300}, "A", siblings)
	if audit.VerificationStatus != "verified" {
		t.Fatalf("expected verified, got %s (note=%s)", audit.VerificationStatus, audit.VerificationNote)
	}
	if len(audit.ClippedEdges) != 0 || len(audit.Overlaps) != 0 {
		t.Fatalf("unexpected findings: clipped=%v overlaps=%v", audit.ClippedEdges, audit.Overlaps)
	}
}

func TestAuditCroppedFigure_EdgeClippingDetected(t *testing.T) {
	// Ink heavily covering the right 3px border band
	imgBytes := makeTestPNG(t, 100, 100, func(img *image.RGBA) {
		for y := 10; y < 90; y++ {
			for x := 96; x < 100; x++ {
				img.Set(x, y, color.RGBA{10, 10, 10, 255})
			}
		}
	})
	audit := AuditCroppedFigure(imgBytes, [4]float64{100, 100, 450, 450}, "", nil)
	if audit.VerificationStatus != "clipped_warning" {
		t.Fatalf("expected clipped_warning, got %s", audit.VerificationStatus)
	}
	if len(audit.ClippedEdges) != 1 || audit.ClippedEdges[0] != "right" {
		t.Fatalf("expected right edge clipped, got %v", audit.ClippedEdges)
	}
	if audit.VerificationNote == "" {
		t.Fatal("expected Chinese verification note")
	}
}

func TestAuditCroppedFigure_FlushEdgeLowerThreshold(t *testing.T) {
	// 12% ink on left border (below 0.18 normal threshold, above 0.10 flush threshold)
	imgBytes := makeTestPNG(t, 100, 100, func(img *image.RGBA) {
		for y := 0; y < 13; y++ {
			for x := 0; x < 3; x++ {
				img.Set(x, y, color.RGBA{0, 0, 0, 255})
			}
		}
	})
	// Not flush -> verified
	nonFlush := AuditCroppedFigure(imgBytes, [4]float64{50, 100, 400, 400}, "", nil)
	if nonFlush.VerificationStatus != "verified" {
		t.Fatalf("expected non-flush 13%% to be verified, got %s", nonFlush.VerificationStatus)
	}
	// Flush to x=0 -> clipped_warning
	flush := AuditCroppedFigure(imgBytes, [4]float64{0, 100, 400, 400}, "", nil)
	if flush.VerificationStatus != "clipped_warning" {
		t.Fatalf("expected flush left 13%% to trigger clipped_warning, got %s", flush.VerificationStatus)
	}
}

func TestAuditCroppedFigure_OptionOverlapWarning(t *testing.T) {
	imgBytes := makeTestPNG(t, 80, 80, nil)
	// A = [100, 100, 300, 300] (area 40000), B = [200, 100, 400, 300] (inter 20000, union 60000 => IoU = 0.333)
	siblings := []SiblingRegionBBox{
		{SubKey: "A", BBoxNorm: [4]float64{100, 100, 300, 300}},
		{SubKey: "C", BBoxNorm: [4]float64{600, 100, 800, 300}},
	}
	audit := AuditCroppedFigure(imgBytes, [4]float64{200, 100, 400, 300}, "B", siblings)
	if audit.VerificationStatus != "overlap_warning" {
		t.Fatalf("expected overlap_warning, got %s", audit.VerificationStatus)
	}
	if len(audit.Overlaps) != 1 || audit.Overlaps[0].OtherSubKey != "A" {
		t.Fatalf("expected overlap with A, got %+v", audit.Overlaps)
	}
	if audit.Overlaps[0].IoU < 0.33 || audit.Overlaps[0].IoU > 0.34 {
		t.Fatalf("expected IoU ~0.333, got %v", audit.Overlaps[0].IoU)
	}
}
