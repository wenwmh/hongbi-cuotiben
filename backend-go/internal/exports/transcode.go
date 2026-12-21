package exports

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	transcodeTimeout    = 15 * time.Second
	maxRasterHeaderRead = 64 * 1024
)

// Transcoder converts WebP / CMYK-or-rotated JPEG / SVG assets into XeLaTeX-native PNG.
type Transcoder interface {
	RasterToPNG(ctx context.Context, data []byte, srcMIME string) ([]byte, error)
	SVGToPNG(ctx context.Context, cleanSVG string) ([]byte, error)
}

// JPEGNeedsTranscode inspects JPEG markers in head (APP1 EXIF orientation != 1 or
// SOF components == 4 CMYK) to decide whether XeLaTeX requires sRGB PNG normalization.
func JPEGNeedsTranscode(head []byte) bool {
	if len(head) < 4 || head[0] != 0xff || head[1] != 0xd8 {
		return false
	}
	i := 2
	for i+3 < len(head) {
		if head[i] != 0xff {
			return false
		}
		for i < len(head) && head[i] == 0xff {
			i++
		}
		if i >= len(head) {
			return false
		}
		marker := head[i]
		i++
		if marker == 0xd9 || marker == 0xda { // EOI / SOS
			return false
		}
		if marker >= 0xd0 && marker <= 0xd7 {
			continue
		}
		if i+2 > len(head) {
			return false
		}
		segLen := int(binary.BigEndian.Uint16(head[i : i+2]))
		if segLen < 2 || i+segLen > len(head) {
			return false
		}
		seg := head[i+2 : i+segLen]
		if (marker == 0xc0 || marker == 0xc1 || marker == 0xc2) && len(seg) >= 6 {
			if seg[5] == 4 {
				return true // CMYK / YCCK
			}
		}
		if marker == 0xe1 && len(seg) >= 14 && string(seg[:6]) == "Exif\x00\x00" {
			if exifOrientationNotNormal(seg[6:]) {
				return true
			}
		}
		i += segLen
	}
	return false
}

func exifOrientationNotNormal(tiff []byte) bool {
	if len(tiff) < 8 {
		return false
	}
	var bo binary.ByteOrder
	switch string(tiff[:2]) {
	case "II":
		bo = binary.LittleEndian
	case "MM":
		bo = binary.BigEndian
	default:
		return false
	}
	ifdOff := int(bo.Uint32(tiff[4:8]))
	if ifdOff < 8 || ifdOff+2 > len(tiff) {
		return false
	}
	count := int(bo.Uint16(tiff[ifdOff : ifdOff+2]))
	for k := 0; k < count; k++ {
		off := ifdOff + 2 + k*12
		if off+12 > len(tiff) {
			break
		}
		if bo.Uint16(tiff[off:off+2]) == 0x0112 {
			val := bo.Uint16(tiff[off+8 : off+10])
			return val >= 2 && val <= 8
		}
	}
	return false
}

// DefaultTranscoder uses explicit-coder stdin/stdout CLI invocations (magick / ffmpeg / rsvg-convert)
// with strict timeouts and byte caps, zero shell, and zero temp files.
type DefaultTranscoder struct{}

func (DefaultTranscoder) RasterToPNG(ctx context.Context, data []byte, srcMIME string) ([]byte, error) {
	if len(data) == 0 || int64(len(data)) > MaxFigureBytes {
		return nil, errors.New("raster input out of bounds")
	}
	coder := ""
	switch srcMIME {
	case "image/webp":
		coder = "webp:-"
	case "image/jpeg":
		coder = "jpeg:-"
	case "image/png":
		coder = "png:-"
	default:
		return nil, fmt.Errorf("unsupported raster mime %q", srcMIME)
	}
	tctx, cancel := context.WithTimeout(ctx, transcodeTimeout)
	defer cancel()

	if path, err := exec.LookPath("magick"); err == nil {
		out, err := runPipeCmd(tctx, path, []string{
			coder, "-auto-orient", "-colorspace", "sRGB",
			"-background", "white", "-alpha", "remove", "-alpha", "off",
			"-resize", "2400x2400>", "png:-",
		}, data)
		if err == nil && isValidPNG(out) {
			return out, nil
		}
	}
	if path, err := exec.LookPath("ffmpeg"); err == nil {
		out, err := runPipeCmd(tctx, path, []string{
			"-v", "error", "-i", "pipe:0", "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1",
		}, data)
		if err == nil && isValidPNG(out) {
			return out, nil
		}
	}
	return nil, fmt.Errorf("failed to transcode %s to png", srcMIME)
}

func (DefaultTranscoder) SVGToPNG(ctx context.Context, cleanSVG string) ([]byte, error) {
	if cleanSVG == "" || len(cleanSVG) > maxSVGBytes {
		return nil, errors.New("invalid svg input")
	}
	tctx, cancel := context.WithTimeout(ctx, transcodeTimeout)
	defer cancel()

	if path, err := exec.LookPath("rsvg-convert"); err == nil {
		out, err := runPipeCmd(tctx, path, []string{"-f", "png", "-b", "white"}, []byte(cleanSVG))
		if err == nil && isValidPNG(out) {
			return out, nil
		}
	}
	if path, err := exec.LookPath("magick"); err == nil {
		out, err := runPipeCmd(tctx, path, []string{
			"-density", "200", "-background", "white", "svg:-", "-alpha", "remove", "-alpha", "off", "png:-",
		}, []byte(cleanSVG))
		if err == nil && isValidPNG(out) {
			return out, nil
		}
	}
	return nil, errors.New("failed to rasterize svg to png")
}

func isValidPNG(b []byte) bool {
	mime, _, ok := DetectRasterMIME(b)
	return ok && mime == "image/png"
}

func runPipeCmd(ctx context.Context, bin string, args []string, stdin []byte) ([]byte, error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Stdin = bytes.NewReader(stdin)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &limitedWriter{w: &stdout, limit: MaxFigureBytes}
	cmd.Stderr = &limitedWriter{w: &stderr, limit: 4096}
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("%s failed: %w", filepath.Base(bin), err)
	}
	return stdout.Bytes(), nil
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
