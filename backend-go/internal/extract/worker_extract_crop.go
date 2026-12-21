package extract

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

type cropBundle struct {
	StemByNormNo map[string]croppedFigureAsset
	PartByNormNo map[string]map[string]croppedFigureAsset
	OptByNormNo  map[string]map[string]croppedFigureAsset
}

func (w *ExtractPaperWorker) cropPageBoxZeroCopy(ctx context.Context, srcKey string, box [4]float64, mode string, cleanBg bool) ([]byte, error) {
	if srcKey == "" || w.WorkDir == "" {
		return nil, errors.New("missing source page key or workDir")
	}
	outRel := filepath.ToSlash(filepath.Join("crops", uuid.NewString()+".jpg"))
	defer assets.RemoveWorkPath(w.WorkDir, outRel, false, w.Logger)

	b := box
	strip := cleanBg
	resp, err := w.PyTools.ImageCropSlice(ctx, pytools.CropSliceRequest{
		Operation:       "figure_crop",
		SourceKey:       srcKey,
		SourceRoot:      "data",
		OutputRelKey:    outRel,
		BBox:            &b,
		Mode:            mode,
		CleanBackground: &cleanBg,
		StripStrayEdges: &strip,
	})
	if err != nil {
		return nil, err
	}
	return assets.ReadWorkFileLimited(w.WorkDir, outRel, resp.OutputRelPath, true, maxCroppedFigBytes)
}

func (w *ExtractPaperWorker) cropExtractedFigures(ctx context.Context, paperID string, rows []ExtractedQuestionRow, pageKeyByNum map[int]string) (cropBundle, []string) {
	bundle := cropBundle{
		StemByNormNo: make(map[string]croppedFigureAsset),
		PartByNormNo: make(map[string]map[string]croppedFigureAsset),
		OptByNormNo:  make(map[string]map[string]croppedFigureAsset),
	}
	var written []string
	for _, row := range rows {
		normNo := NormalizeQuestionNo(row.No)
		if row.FigureBBox != nil {
			pg := 1
			if row.FigurePage != nil {
				pg = *row.FigurePage
			} else if row.StemPage != nil {
				pg = *row.StemPage
			}
			cleanBg := row.FigureKind == "illustration"
			if cropped, err := w.cropPageBoxZeroCopy(ctx, pageKeyByNum[pg], *row.FigureBBox, "default", cleanBg); err == nil && len(cropped) > 0 {
				figKey := fmt.Sprintf("papers/%s/figures/%s-%s.jpg", paperID, safeKeySeg(row.No), uuid.NewString())
				if putErr := w.Store.Put(ctx, figKey, cropped); putErr == nil {
					written = append(written, figKey)
					audit := figures.AuditCroppedFigure(cropped, *row.FigureBBox, "", nil)
					bundle.StemByNormNo[normNo] = croppedFigureAsset{Key: figKey, Audit: audit}
				}
			}
		}

		if len(row.PartFigures) > 0 {
			pmap := make(map[string]croppedFigureAsset)
			for _, pf := range row.PartFigures {
				if pf.FigureBBox == nil {
					continue
				}
				pg := 1
				if pf.FigurePage != nil {
					pg = *pf.FigurePage
				}
				cleanBg := pf.FigureKind == "illustration"
				if cropped, err := w.cropPageBoxZeroCopy(ctx, pageKeyByNum[pg], *pf.FigureBBox, "default", cleanBg); err == nil && len(cropped) > 0 {
					figKey := fmt.Sprintf("papers/%s/figures/part-%s-%s.jpg", paperID, safeKeySeg(pf.PartNo), uuid.NewString())
					if putErr := w.Store.Put(ctx, figKey, cropped); putErr == nil {
						written = append(written, figKey)
						audit := figures.AuditCroppedFigure(cropped, *pf.FigureBBox, pf.PartID, nil)
						k := pf.PartID
						if k == "" {
							k = NormalizeQuestionNo(pf.PartNo)
						}
						pmap[k] = croppedFigureAsset{Key: figKey, Audit: audit}
					}
				}
			}
			if len(pmap) > 0 {
				bundle.PartByNormNo[normNo] = pmap
			}
		}

		if len(row.OptionFigures) > 0 {
			omap := make(map[string]croppedFigureAsset)
			var siblings []figures.SiblingRegionBBox
			for _, om := range row.OptionFigures {
				if om.FigureBBox != nil {
					siblings = append(siblings, figures.SiblingRegionBBox{SubKey: om.OptionKey, BBoxNorm: *om.FigureBBox})
				}
			}
			for _, om := range row.OptionFigures {
				if om.FigureBBox == nil {
					continue
				}
				pg := 1
				if om.FigurePage != nil {
					pg = *om.FigurePage
				}
				if cropped, err := w.cropPageBoxZeroCopy(ctx, pageKeyByNum[pg], *om.FigureBBox, "option", true); err == nil && len(cropped) > 0 {
					figKey := fmt.Sprintf("papers/%s/figures/opt-%s-%s.jpg", paperID, safeKeySeg(om.OptionKey), uuid.NewString())
					if putErr := w.Store.Put(ctx, figKey, cropped); putErr == nil {
						written = append(written, figKey)
						audit := figures.AuditCroppedFigure(cropped, *om.FigureBBox, om.OptionKey, siblings)
						mk := om.PartID + "::" + strings.ToUpper(om.OptionKey)
						omap[mk] = croppedFigureAsset{Key: figKey, Audit: audit}
					}
				}
			}
			if len(omap) > 0 {
				bundle.OptByNormNo[normNo] = omap
			}
		}
	}
	return bundle, written
}

func filterVisualSources(raw []byte) []figures.SourceFile {
	var all []figures.SourceFile
	_ = json.Unmarshal(raw, &all)
	var out []figures.SourceFile
	for _, f := range all {
		if f.Mime != DocxMimeType && strings.TrimSpace(f.Key) != "" {
			out = append(out, f)
		}
	}
	return out
}

func allImageSources(files []figures.SourceFile) bool {
	for _, f := range files {
		if !strings.HasPrefix(strings.ToLower(f.Mime), "image/") {
			return false
		}
	}
	return len(files) > 0
}

func normalizeRotDeg(deg int) int16 {
	m := ((deg % 360) + 360) % 360
	switch m {
	case 90, 180, 270:
		return int16(m)
	default:
		return 0
	}
}

func safeKeySeg(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		} else if !unicode.IsSpace(r) {
			b.WriteByte('_')
		}
	}
	s := strings.Trim(b.String(), "_")
	if s == "" {
		return "q"
	}
	if len(s) > 32 {
		return s[:32]
	}
	return s
}

func truncateErrMsg(s string, maxRunes int) string {
	r := []rune(strings.ReplaceAll(strings.TrimSpace(s), "\x00", ""))
	if len(r) <= maxRunes {
		return string(r)
	}
	return string(r[:maxRunes])
}
