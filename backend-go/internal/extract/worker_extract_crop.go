package extract

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

var reGraphicChoiceStripStem = regexp.MustCompile(`(?:四[款个幅张组]|下列(?:四[款个幅张组])?).*(?:图标|图形|图案)|(?:中心对称|轴对称).*(?:图形|图案|图标)`)

type cropBundle struct {
	StemByNormNo            map[string]croppedFigureAsset
	PartByNormNo            map[string]map[string]croppedFigureAsset
	OptByNormNo             map[string]map[string]croppedFigureAsset
	AutoSplitLayoutByNormNo map[string]string
	PoolQIDByNormNo         map[string]string
}

type splitOptionStripResp struct {
	Splittable bool `json:"splittable"`
	Items      []struct {
		Index  int    `json:"index"`
		Data   string `json:"data"`
		Width  int    `json:"width"`
		Height int    `json:"height"`
	} `json:"items"`
}

func callSplitOptionStrip(ctx context.Context, py *pytools.Client, imgBytes []byte, expectedCount int) ([][]byte, bool) {
	if py == nil || len(imgBytes) == 0 || expectedCount < 2 || expectedCount > 6 {
		return nil, false
	}
	var resp splitOptionStripResp
	err := py.PostJSON(ctx, "/image/split-option-strip", map[string]any{
		"data":           base64.StdEncoding.EncodeToString(imgBytes),
		"expected_count": expectedCount,
	}, &resp)
	if err != nil || !resp.Splittable || len(resp.Items) != expectedCount {
		return nil, false
	}
	slices := make([][]byte, expectedCount)
	for i, item := range resp.Items {
		if strings.TrimSpace(item.Data) == "" {
			return nil, false
		}
		raw, derr := base64.StdEncoding.DecodeString(item.Data)
		if derr != nil || len(raw) == 0 {
			return nil, false
		}
		slices[i] = raw
	}
	return slices, true
}

func (w *ExtractPaperWorker) cropPageBoxZeroCopy(ctx context.Context, srcKey string, box [4]float64, mode string, cleanBg bool) ([]byte, error) {
	if srcKey == "" {
		return nil, &pytools.APIError{Status: 404, Detail: "原卷页图缺失"}
	}
	if w.WorkDir == "" || w.PyTools == nil {
		return nil, errors.New("裁图服务未配置")
	}
	outRel := filepath.ToSlash(filepath.Join("crops", uuid.NewString()+".jpg"))
	defer assets.RemoveWorkPath(w.WorkDir, outRel, false, w.Logger)

	b := box
	strip := cleanBg
	resp, err := w.PyTools.ImageCropSlice(ctx, pytools.CropSliceRequest{
		Operation:       pytools.FigureCrop,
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

type optionSiblingGroupKey struct {
	partID string
	page   int
}

func (w *ExtractPaperWorker) cropExtractedFigures(
	ctx context.Context,
	paperID string,
	rows []ExtractedQuestionRow,
	pageKeyBySourcePage map[int]string,
	plannedPoolQIDs map[string]string,
) (cropBundle, []string) {
	bundle := cropBundle{
		StemByNormNo:            make(map[string]croppedFigureAsset),
		PartByNormNo:            make(map[string]map[string]croppedFigureAsset),
		OptByNormNo:             make(map[string]map[string]croppedFigureAsset),
		AutoSplitLayoutByNormNo: make(map[string]string),
		PoolQIDByNormNo:         plannedPoolQIDs,
	}
	var written []string
	for i := range rows {
		row := &rows[i]
		normNo := NormalizeQuestionNo(row.No)
		poolQID := plannedPoolQIDs[normNo]
		if poolQID == "" {
			poolQID = uuid.NewString()
			if bundle.PoolQIDByNormNo != nil {
				bundle.PoolQIDByNormNo[normNo] = poolQID
			}
		}

		var stemCropped []byte
		stemPage := 0
		if row.FigureBBox != nil && row.FigureKind == "illustration" {
			if row.FigurePage != nil {
				stemPage = *row.FigurePage
			} else if row.StemPage != nil {
				stemPage = *row.StemPage
			}
			cleanBg := row.FigureKind == "illustration"
			if cropped, err := w.cropPageBoxZeroCopy(ctx, pageKeyBySourcePage[stemPage], *row.FigureBBox, pytools.CropStem, cleanBg); err != nil || len(cropped) == 0 {
				row.FigureVerificationStatus, row.FigureVerificationNote = "rejected", pytools.CropErrorMessage(err)
			} else {
				stemCropped = cropped
				figKey := fmt.Sprintf("papers/%s/figures/%s-%s.jpg", paperID, safeKeySeg(row.No), uuid.NewString())
				if putErr := w.Store.Put(ctx, figKey, cropped); putErr != nil {
					row.FigureVerificationStatus, row.FigureVerificationNote = "rejected", "配图保存失败，待审"
				} else {
					written = append(written, figKey)
					audit := figures.AuditCroppedFigure(cropped, *row.FigureBBox, "", nil)
					bundle.StemByNormNo[normNo] = croppedFigureAsset{Key: figKey, Audit: audit, Origin: "ai"}
				}
			}
		}

		if len(row.PartFigures) > 0 {
			pmap := make(map[string]croppedFigureAsset)
			for j := range row.PartFigures {
				pf := &row.PartFigures[j]
				if pf.FigureBBox == nil || pf.FigureKind != "illustration" || IsProgrammaticDiagramKind(row.FigureKind) {
					continue
				}
				pg := 0
				if pf.FigurePage != nil {
					pg = *pf.FigurePage
				}
				cleanBg := pf.FigureKind == "illustration"
				if cropped, err := w.cropPageBoxZeroCopy(ctx, pageKeyBySourcePage[pg], *pf.FigureBBox, pytools.CropStem, cleanBg); err != nil || len(cropped) == 0 {
					pf.VerificationStatus, pf.VerificationNote = "rejected", pytools.CropErrorMessage(err)
				} else {
					figKey := fmt.Sprintf("questions/%s/figures/part-%s-%s.jpg", poolQID, safeKeySeg(pf.PartNo), uuid.NewString())
					if putErr := w.Store.Put(ctx, figKey, cropped); putErr != nil {
						pf.VerificationStatus, pf.VerificationNote = "rejected", "配图保存失败，待审"
					} else {
						written = append(written, figKey)
						audit := figures.AuditCroppedFigure(cropped, *pf.FigureBBox, pf.PartID, nil)
						k := pf.PartID
						if k == "" {
							k = NormalizeQuestionNo(pf.PartNo)
						}
						pmap[k] = croppedFigureAsset{Key: figKey, Audit: audit, Origin: "ai"}
					}
				}
			}
			if len(pmap) > 0 {
				bundle.PartByNormNo[normNo] = pmap
			}
		}

		omap := make(map[string]croppedFigureAsset)
		if len(row.OptionFigures) > 0 {
			// Group sibling bboxes strictly by (PartID, FigurePage) to prevent cross-part/cross-page false overlap warnings.
			siblingsByGroup := make(map[optionSiblingGroupKey][]figures.SiblingRegionBBox)
			for j := range row.OptionFigures {
				om := &row.OptionFigures[j]
				if om.FigureBBox == nil || om.FigureKind != "illustration" || IsProgrammaticDiagramKind(row.FigureKind) {
					continue
				}
				pg := 0
				if om.FigurePage != nil {
					pg = *om.FigurePage
				}
				gk := optionSiblingGroupKey{partID: om.PartID, page: pg}
				siblingsByGroup[gk] = append(siblingsByGroup[gk], figures.SiblingRegionBBox{
					SubKey:   strings.ToUpper(om.OptionKey),
					BBoxNorm: *om.FigureBBox,
				})
			}
			for j := range row.OptionFigures {
				om := &row.OptionFigures[j]
				if om.FigureBBox == nil || om.FigureKind != "illustration" || IsProgrammaticDiagramKind(row.FigureKind) {
					continue
				}
				pg := 0
				if om.FigurePage != nil {
					pg = *om.FigurePage
				}
				if cropped, err := w.cropPageBoxZeroCopy(ctx, pageKeyBySourcePage[pg], *om.FigureBBox, pytools.CropOption, true); err != nil || len(cropped) == 0 {
					om.VerificationStatus, om.VerificationNote = "rejected", pytools.CropErrorMessage(err)
				} else {
					figKey := fmt.Sprintf("questions/%s/figures/opt-%s-%s.jpg", poolQID, safeKeySeg(om.OptionKey), uuid.NewString())
					if putErr := w.Store.Put(ctx, figKey, cropped); putErr != nil {
						om.VerificationStatus, om.VerificationNote = "rejected", "配图保存失败，待审"
					} else {
						written = append(written, figKey)
						gk := optionSiblingGroupKey{partID: om.PartID, page: pg}
						audit := figures.AuditCroppedFigure(cropped, *om.FigureBBox, strings.ToUpper(om.OptionKey), siblingsByGroup[gk])
						mk := om.PartID + "::" + strings.ToUpper(om.OptionKey)
						omap[mk] = croppedFigureAsset{Key: figKey, Audit: audit, Origin: "ai"}
					}
				}
			}
		}

		// Fallback auto-split for 4-panel horizontal graphic choice strips tagged as in_stem_figure.
		if len(omap) == 0 &&
			row.Kind == "choice" &&
			row.OptionLayout == "in_stem_figure" &&
			row.FigureSvg == nil &&
			len(row.DiagramSpec) == 0 &&
			len(stemCropped) > 0 &&
			row.FigureBBox != nil &&
			reGraphicChoiceStripStem.MatchString(row.StemLatex) {
			optKeys := []string{"A", "B", "C", "D"}
			if len(row.StructuredOptions) >= 2 && len(row.StructuredOptions) <= 6 {
				optKeys = make([]string, len(row.StructuredOptions))
				for i, o := range row.StructuredOptions {
					optKeys[i] = strings.ToUpper(strings.TrimSpace(o.Key))
				}
			}
			if slices, ok := callSplitOptionStrip(ctx, w.PyTools, stemCropped, len(optKeys)); ok {
				allPut := true
				var splitKeys []string
				bx := *row.FigureBBox
				stepW := (bx[2] - bx[0]) / float64(len(optKeys))
				for i, key := range optKeys {
					figKey := fmt.Sprintf("questions/%s/figures/opt-%s-%s.jpg", poolQID, safeKeySeg(key), uuid.NewString())
					if putErr := w.Store.Put(ctx, figKey, slices[i]); putErr != nil {
						allPut = false
						break
					}
					splitKeys = append(splitKeys, figKey)
					subBox := [4]float64{bx[0] + float64(i)*stepW, bx[1], bx[0] + float64(i+1)*stepW, bx[3]}
					omap["::"+key] = croppedFigureAsset{
						Key:    figKey,
						Audit:  figures.AuditCroppedFigure(slices[i], subBox, key, nil),
						Origin: "auto_split",
						BBox:   &subBox,
						Page:   int32(stemPage),
					}
				}
				if allPut {
					written = append(written, splitKeys...)
					delete(bundle.StemByNormNo, normNo)
					bundle.AutoSplitLayoutByNormNo[normNo] = "inline-4"
				} else {
					for k := range omap {
						delete(omap, k)
					}
					written = append(written, splitKeys...)
				}
			}
		}

		if len(omap) > 0 {
			bundle.OptByNormNo[normNo] = omap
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
