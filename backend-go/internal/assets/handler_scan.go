package assets

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net/http"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

type detectCornersBody struct {
	Data *string `json:"data"`
}

func (s *Service) handleDetectCorners(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if ok, retry := s.scanLimiter.Take(actor.ID); !ok {
		return ErrTooManyRequests("图片扫描请求过于频繁，请稍后重试", retry)
	}
	if s.py == nil {
		return ErrServiceUnavailable("图片扫描服务繁忙，请稍后重试")
	}

	var body detectCornersBody
	if err := DecodeStrictJSON(w, r, ImageJSONBodyLimit, &body); err != nil {
		return err
	}
	if body.Data == nil || len(*body.Data) < 4 || len(*body.Data) > 20_000_000 {
		return ErrBadRequest("数据校验失败")
	}
	imgBytes, err := decodeScanBitmap(*body.Data)
	if err != nil {
		return err
	}
	out, err := s.py.DetectDocumentCorners(r.Context(), imgBytes)
	if err != nil {
		switch pytools.StatusCode(err) {
		case http.StatusServiceUnavailable:
			return ErrServiceUnavailable("图片扫描服务繁忙，请稍后重试")
		case http.StatusUnprocessableEntity:
			return ErrBadRequest("图片无法解析，请重新上传清晰图片")
		default:
			return err
		}
	}
	WriteJSON(w, http.StatusOK, out)
	return nil
}

// StrictCorners enforces exact 4x2 tuple lengths during JSON decoding (no zero-fill or truncation).
type StrictCorners [4][2]float64

func (c *StrictCorners) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null corners")
	}
	var raw [][]float64
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return err
	}
	if len(raw) != 4 {
		return errors.New("corners must have exactly 4 points")
	}
	for i := 0; i < 4; i++ {
		if len(raw[i]) != 2 {
			return errors.New("each corner must have exactly 2 coordinates")
		}
		x, y := raw[i][0], raw[i][1]
		if math.IsNaN(x) || math.IsInf(x, 0) || math.IsNaN(y) || math.IsInf(y, 0) {
			return errors.New("non-finite corner coordinate")
		}
		c[i] = [2]float64{x, y}
	}
	return nil
}

type scanImageBody struct {
	Data        *string        `json:"data"`
	Mode        *string        `json:"mode"`
	Corners     *StrictCorners `json:"corners"`
	RotationDeg *int           `json:"rotationDeg"`
	Deskew      *bool          `json:"deskew"`
}

func (s *Service) handleScanImage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if ok, retry := s.scanLimiter.Take(actor.ID); !ok {
		return ErrTooManyRequests("图片扫描请求过于频繁，请稍后重试", retry)
	}
	if s.py == nil {
		return ErrServiceUnavailable("图片扫描服务繁忙，请稍后重试")
	}

	var body scanImageBody
	if err := DecodeStrictJSON(w, r, ImageJSONBodyLimit, &body); err != nil {
		return err
	}
	if body.Data == nil || len(*body.Data) < 4 || len(*body.Data) > 20_000_000 {
		return ErrBadRequest("数据校验失败")
	}
	mode := "shadow_clean"
	if body.Mode != nil {
		mode = *body.Mode
	}
	if mode != "auto" && mode != "shadow_clean" && mode != "perspective_scan" {
		return ErrBadRequest("数据校验失败")
	}
	rot := 0
	if body.RotationDeg != nil {
		rot = *body.RotationDeg
	}
	if rot != 0 && rot != 90 && rot != 180 && rot != 270 {
		return ErrBadRequest("数据校验失败")
	}
	deskew := true
	if body.Deskew != nil {
		deskew = *body.Deskew
	}
	var cornersArg *[4][2]float64
	if body.Corners != nil {
		arr := [4][2]float64(*body.Corners)
		for _, pt := range arr {
			if pt[0] < 0 || pt[0] > 1000 || pt[1] < 0 || pt[1] > 1000 {
				return ErrBadRequest("数据校验失败")
			}
		}
		cornersArg = &arr
	}
	imgBytes, err := decodeScanBitmap(*body.Data)
	if err != nil {
		return err
	}
	if mode == "perspective_scan" && cornersArg == nil {
		return ErrBadRequest("透视拉平模式需要提供 4 个角点坐标")
	}

	out, err := s.py.ScanDocumentImage(r.Context(), pytools.ScanDocumentRequest{
		ImageData:   imgBytes,
		Mode:        mode,
		Corners:     cornersArg,
		RotationDeg: rot,
		Deskew:      deskew,
	})
	if err != nil {
		switch pytools.StatusCode(err) {
		case http.StatusServiceUnavailable:
			return ErrServiceUnavailable("图片扫描服务繁忙，请稍后重试")
		case http.StatusUnprocessableEntity:
			return ErrBadRequest("四角选区无效或图片无法扫描，请调整后重试")
		default:
			return err
		}
	}

	WriteJSON(w, http.StatusOK, map[string]any{
		"data":        out.Data,
		"width":       out.Width,
		"height":      out.Height,
		"appliedWarp": out.AppliedWarp,
		"confident":   out.Confident,
		"corners":     out.Corners,
	})
	return nil
}

func decodeScanBitmap(b64 string) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, ErrBadRequest("数据校验失败")
	}
	if len(raw) == 0 || len(raw) > MaxScanImageBytes {
		return nil, ErrBadRequest("扫描图片为空或超过 15 MB 大小上限")
	}
	mimeType, trimmed, ok := SniffAllowedUpload(raw)
	if !ok || mimeType == "application/pdf" {
		return nil, ErrBadRequest("扫描仅支持 JPG / PNG / WebP / HEIC 图片格式")
	}
	return trimmed, nil
}
