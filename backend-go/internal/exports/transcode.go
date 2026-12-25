package exports

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	transcodeTimeout              = 15 * time.Second
	maxRasterHeaderRead           = 64 * 1024
	maxRasterConfigRead           = 512 * 1024
	MaxRasterDimension            = 12_000
	MaxRasterPixels         int64 = 25_000_000
	MaxRasterEdge                 = 2400
	maxConcurrentTranscodes       = 2
)

// ErrRasterPixelBomb indicates a raster image header declares dimensions beyond safe memory limits.
var ErrRasterPixelBomb = errors.New("raster image dimensions exceed safety limit")

var defaultTranscodeSem = make(chan struct{}, maxConcurrentTranscodes)

// Transcoder converts WebP / CMYK-or-rotated JPEG / SVG assets into XeLaTeX-native PNG.
type Transcoder interface {
	RasterToPNG(ctx context.Context, data []byte, srcMIME string) ([]byte, error)
	SVGToPNG(ctx context.Context, cleanSVG string) ([]byte, error)
	CanRasterizeSVG() bool
}

// PureGoTranscoder performs zero-CGO, zero-os/exec raster normalization in pure Go
// (compatible with FROM scratch runtime containers) and delegates SVG rasterization
// to the read-only py-tools sandbox via /v2/image/crop-slice.
type PureGoTranscoder struct {
	pyTools *pytools.Client
	workDir string
	sem     chan struct{}
}

// NewTranscoder creates a PureGoTranscoder with a bounded concurrency semaphore.
// When pyClient is non-nil, SVG-to-PNG rasterization uses py-tools /v2/image/crop-slice
// sharing workDir (defaults to HONGBI_WORK_DIR or /tmp/hongbi-work).
func NewTranscoder(pyClient *pytools.Client, workDir string) *PureGoTranscoder {
	wd := strings.TrimSpace(workDir)
	if wd == "" {
		wd = strings.TrimSpace(os.Getenv("HONGBI_WORK_DIR"))
	}
	if wd == "" {
		wd = "/tmp/hongbi-work"
	}
	sweepOrphanFiles(filepath.Join(wd, "exports-svg"), "", ".png", orphanSpoolMaxAge, time.Now())
	return &PureGoTranscoder{
		pyTools: pyClient,
		workDir: wd,
		sem:     make(chan struct{}, maxConcurrentTranscodes),
	}
}

func (t *PureGoTranscoder) acquireSem(ctx context.Context) (func(), error) {
	sem := t.sem
	if sem == nil {
		sem = defaultTranscodeSem
	}
	select {
	case sem <- struct{}{}:
		return func() { <-sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// DefaultTranscoder is a zero-value-safe pure-Go transcoder for raster normalization.
type DefaultTranscoder struct{}

func (DefaultTranscoder) RasterToPNG(ctx context.Context, data []byte, srcMIME string) ([]byte, error) {
	return (&PureGoTranscoder{sem: defaultTranscodeSem}).RasterToPNG(ctx, data, srcMIME)
}

func (DefaultTranscoder) SVGToPNG(ctx context.Context, cleanSVG string) ([]byte, error) {
	return (&PureGoTranscoder{sem: defaultTranscodeSem}).SVGToPNG(ctx, cleanSVG)
}

func (DefaultTranscoder) CanRasterizeSVG() bool {
	return false
}

// CheckRasterConfig decodes only image header dimensions (never pixel buffers)
// and rejects zero/invalid dimensions or pixel bombs (> 12000px edge or > 25MP).
func CheckRasterConfig(r io.Reader) (image.Config, string, error) {
	cfg, format, err := image.DecodeConfig(r)
	if err != nil {
		return image.Config{}, "", fmt.Errorf("decode raster config: %w", err)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 ||
		cfg.Width > MaxRasterDimension || cfg.Height > MaxRasterDimension ||
		int64(cfg.Width)*int64(cfg.Height) > MaxRasterPixels {
		return image.Config{}, format, fmt.Errorf("%w (%dx%d)", ErrRasterPixelBomb, cfg.Width, cfg.Height)
	}
	return cfg, format, nil
}

// JPEGNeedsTranscode inspects JPEG markers in head (APP1 EXIF orientation != 1 or
// SOF components == 4 CMYK) to decide whether XeLaTeX requires sRGB PNG normalization.
func JPEGNeedsTranscode(head []byte) bool {
	isCMYK, orient := inspectJPEGMarkers(head)
	return isCMYK || (orient >= 2 && orient <= 8)
}

// ParseJPEGExifOrientation returns the EXIF orientation tag (1..8) from a JPEG header,
// defaulting to 1 (normal) when absent or invalid.
func ParseJPEGExifOrientation(head []byte) int {
	_, orient := inspectJPEGMarkers(head)
	if orient < 1 || orient > 8 {
		return 1
	}
	return orient
}

func inspectJPEGMarkers(head []byte) (isCMYK bool, orient int) {
	orient = 1
	if len(head) < 4 || head[0] != 0xff || head[1] != 0xd8 {
		return false, 1
	}
	i := 2
	for i+3 < len(head) {
		if head[i] != 0xff {
			return isCMYK, orient
		}
		for i < len(head) && head[i] == 0xff {
			i++
		}
		if i >= len(head) {
			return isCMYK, orient
		}
		marker := head[i]
		i++
		if marker == 0xd9 || marker == 0xda { // EOI / SOS
			return isCMYK, orient
		}
		if marker >= 0xd0 && marker <= 0xd7 {
			continue
		}
		if i+2 > len(head) {
			return isCMYK, orient
		}
		segLen := int(binary.BigEndian.Uint16(head[i : i+2]))
		if segLen < 2 || i+segLen > len(head) {
			return isCMYK, orient
		}
		seg := head[i+2 : i+segLen]
		if (marker == 0xc0 || marker == 0xc1 || marker == 0xc2) && len(seg) >= 6 {
			if seg[5] == 4 {
				isCMYK = true
			}
		}
		if marker == 0xe1 && len(seg) >= 14 && string(seg[:6]) == "Exif\x00\x00" {
			if o := parseExifOrientation(seg[6:]); o >= 1 && o <= 8 {
				orient = o
			}
		}
		i += segLen
	}
	return isCMYK, orient
}

func parseExifOrientation(tiff []byte) int {
	if len(tiff) < 8 {
		return 1
	}
	var bo binary.ByteOrder
	switch string(tiff[:2]) {
	case "II":
		bo = binary.LittleEndian
	case "MM":
		bo = binary.BigEndian
	default:
		return 1
	}
	ifdOff := int(bo.Uint32(tiff[4:8]))
	if ifdOff < 8 || ifdOff+2 > len(tiff) {
		return 1
	}
	count := int(bo.Uint16(tiff[ifdOff : ifdOff+2]))
	for k := 0; k < count; k++ {
		off := ifdOff + 2 + k*12
		if off+12 > len(tiff) {
			break
		}
		if bo.Uint16(tiff[off:off+2]) == 0x0112 {
			val := int(bo.Uint16(tiff[off+8 : off+10]))
			if val >= 1 && val <= 8 {
				return val
			}
			return 1
		}
	}
	return 1
}

func isValidPNG(b []byte) bool {
	mime, _, ok := DetectRasterMIME(b)
	return ok && mime == "image/png"
}

type limitedWriter struct {
	w       io.Writer
	limit   int64
	written int64
}

func (lw *limitedWriter) Write(p []byte) (int, error) {
	if lw.written+int64(len(p)) > lw.limit {
		return 0, storage.ErrByteBudget
	}
	n, err := lw.w.Write(p)
	lw.written += int64(n)
	return n, err
}
