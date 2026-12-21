package exports

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"math"

	xdraw "golang.org/x/image/draw"
	"golang.org/x/image/webp"
)

// RasterToPNG normalizes PNG / JPEG (including CMYK and EXIF-rotated) / WebP bytes
// into a flat sRGB white-background PNG (<= 2400px longest edge) in pure Go.
func (t *PureGoTranscoder) RasterToPNG(ctx context.Context, data []byte, srcMIME string) ([]byte, error) {
	if len(data) == 0 || int64(len(data)) > MaxFigureBytes {
		return nil, errors.New("raster input out of bounds")
	}
	switch srcMIME {
	case "image/webp", "image/jpeg", "image/png":
	default:
		return nil, fmt.Errorf("unsupported raster mime %q", srcMIME)
	}

	// Enforce pixel bomb ceiling BEFORE allocating any pixel buffer!
	if _, _, err := CheckRasterConfig(bytes.NewReader(data)); err != nil {
		return nil, err
	}

	release, err := t.acquireSem(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	if err := ctx.Err(); err != nil {
		return nil, err
	}

	var src image.Image
	switch srcMIME {
	case "image/webp":
		src, err = webp.Decode(bytes.NewReader(data))
	case "image/jpeg":
		src, err = jpeg.Decode(bytes.NewReader(data))
	case "image/png":
		src, err = png.Decode(bytes.NewReader(data))
	}
	if err != nil {
		return nil, fmt.Errorf("decode %s: %w", srcMIME, err)
	}

	rgba := flattenOntoWhiteRGBA(src)
	if srcMIME == "image/jpeg" {
		if orient := ParseJPEGExifOrientation(data); orient >= 2 && orient <= 8 {
			rgba = applyExifOrientation(rgba, orient)
		}
	}
	rgba = downscaleIfNeeded(rgba, MaxRasterEdge)

	var out bytes.Buffer
	lw := &limitedWriter{w: &out, limit: MaxFigureBytes}
	if err := png.Encode(lw, rgba); err != nil {
		return nil, fmt.Errorf("encode png: %w", err)
	}
	raw := out.Bytes()
	if !isValidPNG(raw) {
		return nil, errors.New("encoded png failed validation")
	}
	return raw, nil
}

func flattenOntoWhiteRGBA(src image.Image) *image.RGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(dst, dst.Bounds(), image.NewUniform(color.RGBA{255, 255, 255, 255}), image.Point{}, draw.Src)
	draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Over)
	return dst
}

func applyExifOrientation(src *image.RGBA, orient int) *image.RGBA {
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	switch orient {
	case 2: // Flip horizontal
		dst := image.NewRGBA(image.Rect(0, 0, w, h))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.SetRGBA(w-1-x, y, src.RGBAAt(x, y))
			}
		}
		return dst
	case 3: // Rotate 180
		dst := image.NewRGBA(image.Rect(0, 0, w, h))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.SetRGBA(w-1-x, h-1-y, src.RGBAAt(x, y))
			}
		}
		return dst
	case 4: // Flip vertical
		dst := image.NewRGBA(image.Rect(0, 0, w, h))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.SetRGBA(x, h-1-y, src.RGBAAt(x, y))
			}
		}
		return dst
	case 5: // Transpose
		dst := image.NewRGBA(image.Rect(0, 0, h, w))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.SetRGBA(y, x, src.RGBAAt(x, y))
			}
		}
		return dst
	case 6: // Rotate 90 CW
		dst := image.NewRGBA(image.Rect(0, 0, h, w))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.SetRGBA(h-1-y, x, src.RGBAAt(x, y))
			}
		}
		return dst
	case 7: // Transverse
		dst := image.NewRGBA(image.Rect(0, 0, h, w))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.SetRGBA(h-1-y, w-1-x, src.RGBAAt(x, y))
			}
		}
		return dst
	case 8: // Rotate 270 CW (90 CCW)
		dst := image.NewRGBA(image.Rect(0, 0, h, w))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				dst.SetRGBA(y, w-1-x, src.RGBAAt(x, y))
			}
		}
		return dst
	default:
		return src
	}
}

func downscaleIfNeeded(src *image.RGBA, maxEdge int) *image.RGBA {
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	longest := w
	if h > longest {
		longest = h
	}
	if longest <= maxEdge || maxEdge <= 0 {
		return src
	}
	scale := float64(maxEdge) / float64(longest)
	nw := int(math.Round(float64(w) * scale))
	nh := int(math.Round(float64(h) * scale))
	if nw < 1 {
		nw = 1
	}
	if nh < 1 {
		nh = 1
	}
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	xdraw.BiLinear.Scale(dst, dst.Bounds(), src, src.Bounds(), xdraw.Src, nil)
	return dst
}

func fallback1x1WhitePNG() []byte {
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.SetRGBA(0, 0, color.RGBA{255, 255, 255, 255})
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}
