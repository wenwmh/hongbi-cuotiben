package service

import (
	"bytes"
	"crypto/sha256"
	"encoding/xml"
	"image"
	_ "image/jpeg"
	"image/png"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type Figure struct {
	Scope        string  `json:"scope"`
	Part         *string `json:"part_id"`
	Key          *string `json:"option_key"`
	Index        int16   `json:"panel_index"`
	Label        string  `json:"panel_label"`
	Kind         string  `json:"figure_kind"`
	Carrier      string  `json:"carrier"`
	SVG          string  `json:"svg_content"`
	Illustration []byte  `json:"clean_illustration"`
	Source       *string `json:"python_source"`
	Approved     bool    `json:"teacher_approved"`
	Evidence     []byte  `json:"evidence_page"`
	Unit         string  `json:"evidence_unit_id"`
	Region       string  `json:"region_id"`
	Segment      int16   `json:"segment_no"`
	Bounds       []int32 `json:"bounds"`
}

type page struct {
	data          []byte
	digest        [32]byte
	width, height int32
}

func decodeImage(data []byte) (image.Image, error) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 16384 || cfg.Height > 16384 ||
		cfg.Width*cfg.Height > 24000000 || (format != "png" && format != "jpeg") {
		return nil, ErrInvalid
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, ErrInvalid
	}
	return img, nil
}

func readPage(data []byte) (page, error) {
	img, err := decodeImage(data)
	if err != nil {
		return page{}, err
	}
	size := img.Bounds().Size()
	return page{data: data, digest: sha256.Sum256(data), width: int32(size.X), height: int32(size.Y)}, nil
}

func (c *command) savePage(p page, attempt *string, order int32) (string, error) {
	id := uuid.NewString()
	var assessment *string
	if attempt != nil {
		assessment = &c.a.AssessmentID
	}
	err := c.q.CreatePage(c, db.CreatePageParams{TenantID: c.Tenant, PageID: id, AssessmentID: assessment, AttemptID: attempt,
		FileID: uuid.NewString(), FilePage: 1, OriginalSha256: p.digest[:], PageSha256: p.digest[:], AlgorithmVersion: "raw-image-v1",
		WidthPx: p.width, HeightPx: p.height, Transform: []float64{1, 0, 0, 0, 1, 0, 0, 0, 1}, LogicalOrder: order})
	if err != nil {
		return "", err
	}
	return id, c.exec("INSERT INTO restricted_pages VALUES ($1,$2,$3)", c.Tenant, id, p.data)
}

type preparedFigure struct {
	Figure
	evidence page
}

var geometry = regexp.MustCompile(`<(path|line|rect|polygon|polyline|circle|ellipse)\b`)
var unsafeSVG = regexp.MustCompile(`(?i)<\s*(script|style|image|use|foreignObject)\b|\bon[a-z]+\s*=|\bhref\s*=|url\s*\(`)

var viewBox = regexp.MustCompile(`^<svg [^>]*\bviewBox="([^"]+)"`)

// Strip non-rendered descriptions before the SVG enters the public snapshot.
func publicSVG(input string) string {
	svg := extract.SanitizeSVG(input)
	decoder := xml.NewDecoder(strings.NewReader(svg))
	var clean strings.Builder
	start := int64(0)
	for decoder.InputOffset() < int64(len(svg)) {
		pos := decoder.InputOffset()
		token, err := decoder.Token()
		if err != nil {
			return ""
		}
		if tag, ok := token.(xml.StartElement); ok && (tag.Name.Local == "title" || tag.Name.Local == "desc") {
			clean.WriteString(svg[start:pos])
			if decoder.Skip() != nil {
				return ""
			}
			start = decoder.InputOffset()
		}
	}
	clean.WriteString(svg[start:])
	return clean.String()
}

func validViewport(svg string) bool {
	match := viewBox.FindStringSubmatch(svg)
	if match == nil {
		return false
	}
	fields := strings.Fields(strings.ReplaceAll(match[1], ",", " "))
	if len(fields) != 4 {
		return false
	}
	for i, field := range fields {
		n, err := strconv.ParseFloat(field, 64)
		if err != nil || math.IsNaN(n) || math.IsInf(n, 0) || (i >= 2 && n <= 0) {
			return false
		}
	}
	return true
}

func prepareFigures(figures []Figure) ([]preparedFigure, error) {
	out := make([]preparedFigure, 0, len(figures))
	for _, f := range figures {
		p, err := readPage(f.Evidence)
		if err != nil || !f.Approved || f.Unit == "" || f.Region == "" || len(f.Bounds) != 4 ||
			f.Bounds[0] < 0 || f.Bounds[1] < 0 || f.Bounds[2] > p.width || f.Bounds[3] > p.height {
			return nil, ErrInvalid
		}
		switch f.Carrier {
		case "svg":
			if len(f.Illustration) != 0 || unsafeSVG.MatchString(f.SVG) {
				return nil, ErrInvalid
			}
			f.SVG = publicSVG(f.SVG)
			if !geometry.MatchString(f.SVG) || !validViewport(f.SVG) || unsafeSVG.MatchString(f.SVG) {
				return nil, ErrInvalid
			}
		case "raster":
			if f.Kind != "illustration" || f.SVG != "" || f.Source != nil || bytes.Equal(f.Illustration, f.Evidence) {
				return nil, ErrInvalid
			}
			img, err := decodeImage(f.Illustration)
			if err != nil {
				return nil, ErrInvalid
			}
			var clean bytes.Buffer
			if err = png.Encode(&clean, img); err != nil {
				return nil, err
			}
			f.Illustration = clean.Bytes()
		default:
			return nil, ErrInvalid
		}
		out = append(out, preparedFigure{f, p})
	}
	return out, nil
}

func (c *command) addFigures(revision string, figures []preparedFigure) error {
	pages := make(map[[32]byte]string)
	for _, f := range figures {
		id, ok := pages[f.evidence.digest]
		if !ok {
			var err error
			id, err = c.savePage(f.evidence, nil, int32(len(pages)+1))
			if err != nil {
				return err
			}
			pages[f.evidence.digest] = id
		}
		err := c.q.AddEvidenceUnit(c, db.AddEvidenceUnitParams{TenantID: c.Tenant, RevisionID: revision,
			PageID: id, EvidenceUnitID: f.Unit, RegionID: f.Region, SegmentNo: f.Segment, Bounds: f.Bounds})
		if err != nil {
			return err
		}
		params := db.AddQuestionFigureParams{TenantID: c.Tenant, RevisionID: revision, FigureID: uuid.NewString(),
			Scope: f.Scope, PartID: f.Part, OptionKey: f.Key, PanelIndex: f.Index, PanelLabel: f.Label, FigureKind: f.Kind,
			Carrier: f.Carrier, PythonSource: f.Source, EvidenceUnitID: f.Unit, Provenance: []byte(`{"approval":"manual"}`)}
		if f.Carrier == "svg" {
			params.SvgContent = &f.SVG
		} else {
			key := uuid.NewString()
			digest := sha256.Sum256(f.Illustration)
			if err = c.q.AddIllustrationAsset(c, db.AddIllustrationAssetParams{TenantID: c.Tenant, AssetKey: key,
				Sha256: digest[:], ApprovedBy: c.User}); err != nil {
				return err
			}
			if err = c.exec("INSERT INTO clean_illustrations VALUES ($1,$2,$3)", c.Tenant, key, f.Illustration); err != nil {
				return err
			}
			params.RasterAssetKey = &key
		}
		if err = c.q.AddQuestionFigure(c, params); err != nil {
			return err
		}
	}
	return nil
}
