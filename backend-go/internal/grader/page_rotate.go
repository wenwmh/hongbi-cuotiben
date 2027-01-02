package grader

import (
	"bytes"
	"fmt"
	"image"
	"image/jpeg"
	_ "image/png"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	_ "golang.org/x/image/webp"
)

func normalizeQuarterTurnDeg(deg int) int {
	r := ((deg % 360) + 360) % 360
	if r == 90 || r == 180 || r == 270 {
		return r
	}
	return 0
}

// rotateImageClockwise returns a new RGBA image rotated clockwise by 90, 180, or 270 degrees.
func rotateImageClockwise(src image.Image, deg int) image.Image {
	rot := normalizeQuarterTurnDeg(deg)
	if rot == 0 || src == nil {
		return src
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return src
	}
	switch rot {
	case 90:
		dst := image.NewRGBA(image.Rect(0, 0, h, w))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.Set(h-1-y, x, src.At(b.Min.X+x, b.Min.Y+y))
			}
		}
		return dst
	case 180:
		dst := image.NewRGBA(image.Rect(0, 0, w, h))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.Set(w-1-x, h-1-y, src.At(b.Min.X+x, b.Min.Y+y))
			}
		}
		return dst
	case 270:
		dst := image.NewRGBA(image.Rect(0, 0, h, w))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.Set(y, w-1-x, src.At(b.Min.X+x, b.Min.Y+y))
			}
		}
		return dst
	default:
		return src
	}
}

// rotateRasterImageBytesJPEG safely decodes JPEG/PNG/WebP within pixel bounds, rotates pixels
// clockwise by deg (90/180/270), and re-encodes to JPEG along with the resulting dimensions.
func rotateRasterImageBytesJPEG(raw []byte, deg, quality int) ([]byte, int, int, error) {
	rot := normalizeQuarterTurnDeg(deg)
	img, err := assets.DecodeImageBounded(raw, assets.MaxDecodeImageDim, assets.MaxDecodeImagePixels)
	if err != nil {
		return nil, 0, 0, fmt.Errorf("旋正解码图片失败: %w", err)
	}
	outImg := rotateImageClockwise(img, rot)
	outBounds := outImg.Bounds()
	w, h := outBounds.Dx(), outBounds.Dy()
	if rot == 0 {
		return raw, w, h, nil
	}
	if quality <= 0 || quality > 100 {
		quality = 90
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, outImg, &jpeg.Options{Quality: quality}); err != nil {
		return nil, 0, 0, fmt.Errorf("旋正重编码 JPEG 失败: %w", err)
	}
	return buf.Bytes(), w, h, nil
}
