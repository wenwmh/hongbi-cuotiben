package figures

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"testing"
)

func makeTestPNG(t *testing.T, w, h int, bg color.RGBA, paint func(img *image.RGBA)) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, bg)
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

func TestAuditCroppedFigure_CleanAndWarmPaperPhoto(t *testing.T) {
	white := color.RGBA{255, 255, 255, 255}
	imgBytes := makeTestPNG(t, 120, 120, white, func(img *image.RGBA) {
		for y := 30; y < 90; y++ {
			for x := 30; x < 90; x++ {
				img.Set(x, y, color.RGBA{20, 20, 20, 255})
			}
		}
	})
	siblings := []SiblingRegionBBox{{SubKey: "B", BBoxNorm: [4]float64{520, 100, 900, 300}}}
	audit := AuditCroppedFigure(imgBytes, [4]float64{100, 100, 480, 300}, "A", siblings)
	if audit.VerificationStatus != "verified" || len(audit.ClippedEdges) != 0 {
		t.Fatalf("expected clean verified, got %+v", audit)
	}

	// R2 P1-5: Warm/gray off-white paper photo (cleanBackground: false, RGB 228,224,215) -> MUST be verified!
	warmPaper := color.RGBA{228, 224, 215, 255}
	warmBytes := makeTestPNG(t, 200, 160, warmPaper, func(img *image.RGBA) {
		for y := 40; y < 120; y++ {
			for x := 40; x < 160; x++ {
				img.Set(x, y, color.RGBA{40, 40, 40, 255})
			}
		}
	})
	warmAudit := AuditCroppedFigure(warmBytes, [4]float64{100, 100, 500, 500}, "", nil)
	if warmAudit.VerificationStatus != "verified" {
		t.Fatalf("warm paper photo must NOT trigger false-positive clipped_warning: %+v", warmAudit)
	}
}

func TestAuditCroppedFigure_FramedTableExemptions(t *testing.T) {
	white := color.RGBA{255, 255, 255, 255}
	black := color.RGBA{15, 15, 15, 255}

	// 1. Table border inset by 1px white margin -> outermost 1px is white -> verified!
	insetTable := makeTestPNG(t, 200, 120, white, func(img *image.RGBA) {
		for x := 1; x < 199; x++ {
			img.Set(x, 1, black)
			img.Set(x, 118, black)
		}
		for y := 1; y < 119; y++ {
			img.Set(1, y, black)
			img.Set(198, y, black)
		}
	})
	if a := AuditCroppedFigure(insetTable, [4]float64{100, 100, 600, 400}, "", nil); a.VerificationStatus != "verified" {
		t.Fatalf("1px-margin framed table must be verified, got %+v", a)
	}

	// 2. Full-span 1px straight outer table box line right at edge -> exempted as table frame -> verified!
	flushTable := makeTestPNG(t, 200, 120, white, func(img *image.RGBA) {
		for x := 0; x < 200; x++ {
			img.Set(x, 0, black)
			img.Set(x, 119, black)
		}
		for y := 0; y < 120; y++ {
			img.Set(0, y, black)
			img.Set(199, y, black)
		}
	})
	if a := AuditCroppedFigure(flushTable, [4]float64{100, 100, 600, 400}, "", nil); a.VerificationStatus != "verified" {
		t.Fatalf("1px full-width straight box frame must be exempted, got %+v", a)
	}
}

func TestAuditCroppedFigure_LocalizedSingleGlyphAndFlushThreshold(t *testing.T) {
	white := color.RGBA{255, 255, 255, 255}
	black := color.RGBA{10, 10, 10, 255}

	// R2 P1-5: 800x400 geometry diagram clipping a single 18px vertex label "C" on right edge (~4.5% global density)
	clippedC := makeTestPNG(t, 800, 400, white, func(img *image.RGBA) {
		for y := 180; y < 198; y++ {
			for x := 794; x < 800; x++ {
				img.Set(x, y, black)
			}
		}
	})
	a := AuditCroppedFigure(clippedC, [4]float64{100, 100, 600, 500}, "", nil)
	if a.VerificationStatus != "clipped_warning" || len(a.ClippedEdges) != 1 || a.ClippedEdges[0] != "right" {
		t.Fatalf("expected 18px clipped vertex label on 800x400 right edge to trigger clipped_warning, got %+v", a)
	}

	// Flush edge tighter threshold: 5px crossing cluster -> verified when non-flush, clipped_warning when flush!
	smallStroke := makeTestPNG(t, 120, 120, white, func(img *image.RGBA) {
		for y := 40; y < 45; y++ {
			for x := 0; x < 3; x++ {
				img.Set(x, y, black)
			}
		}
	})
	if nf := AuditCroppedFigure(smallStroke, [4]float64{50, 100, 400, 400}, "", nil); nf.VerificationStatus != "verified" {
		t.Fatalf("expected 5px non-flush crossing to be verified, got %+v", nf)
	}
	if fl := AuditCroppedFigure(smallStroke, [4]float64{0, 100, 400, 400}, "", nil); fl.VerificationStatus != "clipped_warning" {
		t.Fatalf("expected 5px flush-left crossing to trigger clipped_warning, got %+v", fl)
	}
}

func TestAuditCroppedFigure_OptionOverlapWarning(t *testing.T) {
	imgBytes := makeTestPNG(t, 80, 80, color.RGBA{255, 255, 255, 255}, nil)
	siblings := []SiblingRegionBBox{
		{SubKey: "A", BBoxNorm: [4]float64{100, 100, 300, 300}},
		{SubKey: "C", BBoxNorm: [4]float64{600, 100, 800, 300}},
	}
	audit := AuditCroppedFigure(imgBytes, [4]float64{200, 100, 400, 300}, "B", siblings)
	if audit.VerificationStatus != "overlap_warning" || len(audit.Overlaps) != 1 || audit.Overlaps[0].OtherSubKey != "A" {
		t.Fatalf("expected overlap_warning with A, got %+v", audit)
	}
}
