package exports_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// makePixelBombPNG crafts a tiny (< 64 byte) valid PNG header declaring 50000x50000 pixels.
func makePixelBombPNG(w, h uint32) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], w)
	binary.BigEndian.PutUint32(ihdr[4:8], h)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 6 // RGBA
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], 13)
	buf.Write(lenBuf[:])
	buf.WriteString("IHDR")
	buf.Write(ihdr)
	var crcBuf [4]byte
	binary.BigEndian.PutUint32(crcBuf[:], crc32.ChecksumIEEE(append([]byte("IHDR"), ihdr...)))
	buf.Write(crcBuf[:])
	return buf.Bytes()
}

// injectExifOrientation inserts an APP1 Exif orientation segment (1..8) right after JPEG SOI.
func injectExifOrientation(jpg []byte, orient uint16) []byte {
	var tiff bytes.Buffer
	tiff.WriteString("II")
	_ = binary.Write(&tiff, binary.LittleEndian, uint16(42))
	_ = binary.Write(&tiff, binary.LittleEndian, uint32(8))
	_ = binary.Write(&tiff, binary.LittleEndian, uint16(1))
	_ = binary.Write(&tiff, binary.LittleEndian, uint16(0x0112))
	_ = binary.Write(&tiff, binary.LittleEndian, uint16(3))
	_ = binary.Write(&tiff, binary.LittleEndian, uint32(1))
	_ = binary.Write(&tiff, binary.LittleEndian, orient)
	_ = binary.Write(&tiff, binary.LittleEndian, uint16(0))
	_ = binary.Write(&tiff, binary.LittleEndian, uint32(0))

	payload := append([]byte("Exif\x00\x00"), tiff.Bytes()...)
	segLen := uint16(len(payload) + 2)
	var out bytes.Buffer
	out.Write(jpg[:2])
	out.Write([]byte{0xff, 0xe1})
	_ = binary.Write(&out, binary.BigEndian, segLen)
	out.Write(payload)
	out.Write(jpg[2:])
	return out.Bytes()
}

func makeCMYKJPEGBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	pngData := makePNGBytes(t, w, h, color.RGBA{30, 120, 210, 255})
	magickPath, err := exec.LookPath("magick")
	if err != nil {
		t.Skip("magick not installed to create CMYK JPEG test fixture")
	}
	cmd := exec.Command(magickPath, "png:-", "-colorspace", "CMYK", "jpg:-")
	cmd.Stdin = bytes.NewReader(pngData)
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("magick CMYK fixture failed: %v", err)
	}
	return out
}

func TestPureGoTranscoderNoExternalCLIsAndPixelBombGuard(t *testing.T) {
	// Generate raster fixtures BEFORE wiping PATH to simulate FROM scratch runtime!
	webpBytes := makeWebPBytes(t, 120, 80, color.RGBA{40, 180, 90, 255})
	cmykBytes := makeCMYKJPEGBytes(t, 100, 60)
	exifBytes := injectExifOrientation(makeJPEGBytes(t, 120, 60, color.RGBA{200, 50, 50, 255}), 6)
	bombBytes := makePixelBombPNG(50_000, 50_000)

	// Wipe PATH completely: ZERO external CLI tools (magick/ffmpeg/rsvg-convert) exist!
	t.Setenv("PATH", "")

	ctx := context.Background()
	tr := exports.DefaultTranscoder{}

	// 1. WebP -> sRGB PNG in pure Go
	outWebP, err := tr.RasterToPNG(ctx, webpBytes, "image/webp")
	if err != nil {
		t.Fatalf("pure-Go WebP->PNG failed with empty PATH: %v", err)
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(outWebP))
	if err != nil || cfg.Width != 120 || cfg.Height != 80 {
		t.Fatalf("unexpected WebP->PNG dims: %+v err=%v", cfg, err)
	}

	// 2. CMYK JPEG -> sRGB PNG in pure Go
	if !exports.JPEGNeedsTranscode(cmykBytes) {
		t.Fatalf("expected JPEGNeedsTranscode=true for CMYK JPEG")
	}
	outCMYK, err := tr.RasterToPNG(ctx, cmykBytes, "image/jpeg")
	if err != nil {
		t.Fatalf("pure-Go CMYK->PNG failed with empty PATH: %v", err)
	}
	if _, err := png.Decode(bytes.NewReader(outCMYK)); err != nil {
		t.Fatalf("CMYK->PNG invalid PNG: %v", err)
	}

	// 3. EXIF Orientation=6 JPEG -> rotated 60x120 sRGB PNG in pure Go
	if !exports.JPEGNeedsTranscode(exifBytes) {
		t.Fatalf("expected JPEGNeedsTranscode=true for EXIF orient 6")
	}
	outExif, err := tr.RasterToPNG(ctx, exifBytes, "image/jpeg")
	if err != nil {
		t.Fatalf("pure-Go EXIF->PNG failed with empty PATH: %v", err)
	}
	cfgExif, _, err := image.DecodeConfig(bytes.NewReader(outExif))
	if err != nil || cfgExif.Width != 60 || cfgExif.Height != 120 {
		t.Fatalf("expected rotated 60x120 PNG for EXIF orient 6, got %dx%d err=%v", cfgExif.Width, cfgExif.Height, err)
	}

	// 4. Pixel bomb (50000x50000 < 64 bytes) MUST be rejected by CheckRasterConfig, RasterToPNG, and AssetPlan!
	if _, err := tr.RasterToPNG(ctx, bombBytes, "image/png"); !errors.Is(err, exports.ErrRasterPixelBomb) {
		t.Fatalf("expected ErrRasterPixelBomb, got %v", err)
	}
	dir := t.TempDir()
	fs, _ := storage.NewLocalFS(dir)
	_ = fs.Put(ctx, "bomb.png", bombBytes)
	_ = fs.Put(ctx, "ok.webp", webpBytes)
	_ = fs.Put(ctx, "ok_cmyk.jpg", cmykBytes)
	_ = fs.Put(ctx, "ok_exif.jpg", exifBytes)
	store := exports.WrapStorage(fs, dir)
	doc := &exports.ExportDocument{
		Title: "无外链纯Go转码验证",
		Questions: []exports.ExportQuestion{
			{Key: "q_bomb", No: "1", Kind: "written", StemLatex: "炸弹图", FigureImageKey: "bomb.png", FigureMode: "image"},
			{Key: "q_webp", No: "2", Kind: "written", StemLatex: "WebP图", FigureImageKey: "ok.webp", FigureMode: "image"},
			{Key: "q_cmyk", No: "3", Kind: "written", StemLatex: "CMYK图", FigureImageKey: "ok_cmyk.jpg", FigureMode: "image"},
			{Key: "q_exif", No: "4", Kind: "written", StemLatex: "EXIF图", FigureImageKey: "ok_exif.jpg", FigureMode: "image"},
		},
	}
	plan := exports.NewAssetPlan()
	if err := plan.PlanDocumentAssets(ctx, store, tr, doc, true); err != nil {
		t.Fatalf("PlanDocumentAssets: %v", err)
	}
	if plan.ByQuestion["q_bomb"].Asset != nil {
		t.Fatalf("expected pixel bomb to be skipped during Phase A inspectRaster")
	}
	if len(plan.Assets) != 3 {
		t.Fatalf("expected 3 transcoded assets (webp/cmyk/exif), got %d", len(plan.Assets))
	}
	var zipBuf bytes.Buffer
	if err := exports.StreamDocumentZip(ctx, &zipBuf, "paper.tex", doc, true,
		exports.RenderOptions{Plan: plan, IncludeGraphicx: true}, store, tr, time.Now().UTC()); err != nil {
		t.Fatalf("StreamDocumentZip with empty PATH failed: %v", err)
	}

	// 5. Mock py-tools /v2/image/crop-slice SVG rasterization
	workDir := t.TempDir()
	validPNG := makePNGBytes(t, 40, 30, color.RGBA{10, 80, 160, 255})
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/image/crop-slice" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Operation    string `json:"operation"`
			SVGText      string `json:"svg_text"`
			OutputRelKey string `json:"output_rel_key"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.Operation != "transcode_for_latex" || !strings.Contains(req.SVGText, "<svg") {
			http.Error(w, "bad req", http.StatusBadRequest)
			return
		}
		outPath := filepath.Join(workDir, filepath.FromSlash(req.OutputRelKey))
		_ = os.MkdirAll(filepath.Dir(outPath), 0o700)
		_ = os.WriteFile(outPath, validPNG, 0o600)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"operation":       "transcode_for_latex",
			"output_rel_path": req.OutputRelKey,
			"width":           40,
			"height":          30,
			"mime":            "image/png",
			"bytes":           len(validPNG),
		})
	}))
	defer pySrv.Close()
	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}
	svgTr := exports.NewTranscoder(pyClient, workDir)
	if !svgTr.CanRasterizeSVG() {
		t.Fatalf("expected CanRasterizeSVG=true with py-tools client")
	}
	svgPNG, err := svgTr.SVGToPNG(ctx, cleanOptionSVG)
	if err != nil || len(svgPNG) == 0 {
		t.Fatalf("py-tools SVGToPNG failed: %v", err)
	}

	// Restore PATH to compile the ZIP produced under PATH="" with real /usr/bin/xelatex!
	t.Setenv("PATH", "/usr/bin:/bin")
	_, logText, pdfSize := extractAndCompileXeLaTeX(t, zipBuf.Bytes())
	if pdfSize == 0 || strings.Contains(logText, "Missing character") {
		t.Fatalf("xelatex compile of pure-Go transcoded ZIP failed: pdf=%d", pdfSize)
	}
}
