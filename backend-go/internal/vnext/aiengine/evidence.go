package aiengine

import (
	"bytes"
	"context"
	"encoding/hex"
	"image"
	"image/color"
	stdraw "image/draw"
	_ "image/jpeg"
	"image/png"
	"math"
	"slices"

	"github.com/jackc/pgx/v5"
	xdraw "golang.org/x/image/draw"
)

const maxPixels = 12_000_000

// Bounds are half-open pixels on the frozen page view, never an ordinal.
type Region struct {
	Page   string `json:"page_id"`
	Bounds [4]int `json:"bounds"`
	Kind   string `json:"kind"`
}
type coverage struct {
	Region
	View, Source, Digest string
}
type slice struct {
	coverage
	raw *image.RGBA
}

func encode(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	if buf.Len() > 12<<20 {
		return nil, ErrEvidence
	}
	return buf.Bytes(), nil
}

func valid(box [4]int, w, h int) bool {
	return box[0] >= 0 && box[1] >= 0 && box[2] > box[0] && box[3] > box[1] && box[2] <= w && box[3] <= h
}

// Only the authenticated draft panel or the exact attempt can select a page.
// The source revision, transform and view are included in the coverage digest.
func readSlice(ctx context.Context, tx pgx.Tx, tenant, attempt, revision, unit string, r Region) (slice, error) {
	var contents, sum []byte
	var w, h, angle int
	var matrix []float64
	var version string
	err := tx.QueryRow(ctx, `SELECT contents,original_sha256,width_px,height_px,rotation_applied,transform,algorithm_version
  FROM document_pages d JOIN restricted_pages USING(tenant_id,page_id)
  WHERE d.tenant_id=$1 AND d.page_id=$2 AND
    (($3<>'' AND d.attempt_id=$3 AND d.assessment_id=$4)
    OR ($3='' AND d.attempt_id IS NULL AND EXISTS(SELECT FROM evidence_units e
      WHERE e.tenant_id=d.tenant_id AND e.page_id=d.page_id AND e.revision_id=$4 AND e.evidence_unit_id=$5)))`,
		tenant, r.Page, attempt, revision, unit).Scan(&contents, &sum, &w, &h, &angle, &matrix, &version)
	if err != nil {
		if err == pgx.ErrNoRows {
			return slice{}, ErrEvidence
		}
		return slice{}, err
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(contents))
	if err != nil || cfg.Width != w || cfg.Height != h || w > 24000000/h || len(matrix) != 9 {
		return slice{}, ErrEvidence
	}
	source := digest(contents)
	if source != hex.EncodeToString(sum) {
		return slice{}, ErrEvidence
	}
	img, _, err := image.Decode(bytes.NewReader(contents))
	if err != nil {
		return slice{}, ErrEvidence
	}
	if angle == 90 || angle == 270 {
		w, h = h, w
	}
	b := r.Bounds
	if !valid(b, w, h) || (b[2]-b[0]) > maxPixels/(b[3]-b[1]) {
		return slice{}, ErrEvidence
	}
	raw, err := cropView(img, matrix, b)
	if err != nil {
		return slice{}, err
	}
	if !visible(raw) {
		return slice{}, ErrEvidence
	}
	return slice{coverage{r, hash(version, angle, matrix), source, digest(raw.Pix)}, raw}, nil
}

func cropView(img image.Image, m []float64, b [4]int) (*image.RGBA, error) {
	out := image.NewRGBA(image.Rect(0, 0, b[2]-b[0], b[3]-b[1]))
	// Adjugate maps view pixel centers to the original without modifying it.
	a, d, g := m[0], m[3], m[6]
	u, e, h := m[1], m[4], m[7]
	c, f, i := m[2], m[5], m[8]
	if math.Abs(a*(e*i-f*h)-u*(d*i-f*g)+c*(d*h-e*g)) < 1e-12 {
		return nil, ErrEvidence
	}
	for y := b[1]; y < b[3]; y++ {
		for x := b[0]; x < b[2]; x++ {
			px, py := float64(x)+.5, float64(y)+.5
			z := (d*h-e*g)*px + (u*g-a*h)*py + a*e - u*d
			sx := int(math.Floor(((e*i-f*h)*px + (c*h-u*i)*py + u*f - c*e) / z))
			sy := int(math.Floor(((f*g-d*i)*px + (a*i-c*g)*py + c*d - a*f) / z))
			if !image.Pt(sx, sy).In(img.Bounds()) {
				return nil, ErrEvidence
			}
			out.Set(x-b[0], y-b[1], img.At(sx, sy))
		}
	}
	return out, nil
}

func pair(left, right image.Image) *image.RGBA {
	size := left.Bounds().Size()
	canvas := image.NewRGBA(image.Rect(0, 0, 2*size.X, size.Y))
	stdraw.Draw(canvas, canvas.Bounds(), image.White, image.Point{}, stdraw.Src)
	stdraw.Draw(canvas, left.Bounds(), left, image.Point{}, stdraw.Over)
	r := right.Bounds().Size()
	scale := math.Min(float64(size.X)/float64(r.X), float64(size.Y)/float64(r.Y))
	w, h := max(1, int(float64(r.X)*scale)), max(1, int(float64(r.Y)*scale))
	x, y := size.X+(size.X-w)/2, (size.Y-h)/2
	xdraw.CatmullRom.Scale(canvas, image.Rect(x, y, x+w, y+h), right, right.Bounds(), stdraw.Over, nil)
	return canvas
}

func (s slice) view(tool, mode string, boxes [][]int) (image.Image, error) {
	bounds := s.raw.Bounds()
	dst := image.NewRGBA(bounds)
	copy(dst.Pix, s.raw.Pix)
	switch tool {
	case overlay:
		if len(boxes) == 0 || len(boxes) > 6 {
			return nil, ErrInvalid
		}
		for _, b := range boxes {
			if len(b) != 4 || !valid([4]int(b), bounds.Dx(), bounds.Dy()) {
				return nil, ErrInvalid
			}
			ink := color.RGBA{192, 25, 25, 255}
			for x := b[0]; x < b[2]; x++ {
				dst.SetRGBA(x, b[1], ink)
				dst.SetRGBA(x, b[3]-1, ink)
			}
			for y := b[1]; y < b[3]; y++ {
				dst.SetRGBA(b[0], y, ink)
				dst.SetRGBA(b[2]-1, y, ink)
			}
		}
	case inspect:
		if !slices.Contains([]string{"raw", "dewatermark", "pencil_boost", "ink_separate", "ink_separate_red_blue"}, mode) {
			return nil, ErrInvalid
		}
		if mode != "raw" {
			enhance(s.raw, dst, mode)
		}
	default:
		return nil, ErrInvalid
	}
	return pair(s.raw, dst), nil
}

// Local background normalization preserves fine strokes on a broad watermark.
// Enhancement is a hint; the original occupies the entire left half.
func enhance(src, dst *image.RGBA, mode string) {
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	stride := w + 1
	sums := make([]int64, stride*(h+1))
	gray := func(x, y int) int { return int(color.GrayModel.Convert(src.RGBAAt(x, y)).(color.Gray).Y) }
	for y := range h {
		for x := range w {
			k := (y+1)*stride + x + 1
			sums[k] = sums[k-1] + sums[k-stride] - sums[k-stride-1] + int64(gray(x, y))
		}
	}
	for y := range h {
		for x := range w {
			x0, x1 := max(0, x-12), min(w, x+13)
			y0, y1 := max(0, y-12), min(h, y+13)
			sum := sums[y1*stride+x1] - sums[y0*stride+x1] - sums[y1*stride+x0] + sums[y0*stride+x0]
			base := int(sum / int64((x1-x0)*(y1-y0)))
			v := gray(x, y)
			if mode == "pencil_boost" {
				v += 2 * (v - base)
			} else if mode == "dewatermark" {
				v = v * 255 / max(1, base)
			} else {
				p := src.RGBAAt(x, y)
				if int(p.R) > int(p.G)+20 || int(p.B) > int(p.G)+20 {
					continue
				}
				v = (255 + v) / 2
			}
			dst.Set(x, y, color.Gray{Y: uint8(min(255, max(0, v)))})
		}
	}
}

// Never truncate a region to fit a montage. Oversized inputs need a human.
func sheets(parts []slice, slots int) ([][]byte, error) {
	if len(parts) == 0 {
		return nil, ErrEvidence
	}
	var result [][]byte
	for chunk := range slices.Chunk(parts, (len(parts)+slots-1)/slots) {
		w, h := 0, 0
		for _, p := range chunk {
			w = max(w, p.raw.Bounds().Dx())
			h += p.raw.Bounds().Dy() + 4
		}
		if h > 10000 || w > maxPixels/h {
			return nil, ErrEvidence
		}
		sheet := image.NewRGBA(image.Rect(0, 0, w, h))
		stdraw.Draw(sheet, sheet.Bounds(), image.White, image.Point{}, stdraw.Src)
		y := 0
		for _, p := range chunk {
			stdraw.Draw(sheet, p.raw.Bounds().Add(image.Pt(0, y)), p.raw, image.Point{}, stdraw.Over)
			y += p.raw.Bounds().Dy() + 4
		}
		b, err := encode(sheet)
		if err != nil {
			return nil, err
		}
		result = append(result, b)
	}
	return result, nil
}

// Check contrast on the same white background used for comparison.
func visible(img image.Image) bool {
	low, high := 65535, 0
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, b, a := img.At(x, y).RGBA()
			v := int((r+g+b)/3 + 65535 - a)
			low, high = min(low, v), max(high, v)
			if high-low > 512 {
				return true
			}
		}
	}
	return false
}
