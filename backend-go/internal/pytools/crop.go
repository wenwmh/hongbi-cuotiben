package pytools

import (
	"errors"
	"fmt"
	"slices"
)

func CropErrorMessage(err error) string {
	switch StatusCode(err) {
	case 400, 422:
		return "裁图参数或图像无效"
	case 401, 403:
		return "无权读取裁图来源"
	case 404:
		return "原卷页图缺失"
	case 429, 503:
		return "裁图服务繁忙，请稍后重试"
	default:
		return "裁图失败，请核对图像或服务状态"
	}
}

var cropModes = []string{CropStem, CropOption, CropRaw}
var cropOperations = []string{FigureCrop, AnswerSlice, CropAndZoom, TranscodeForLaTeX}
var sourceRoots = []string{"data", "work"}
var outputFormats = []string{"jpeg", "png", "webp"}
var regionKinds = []string{"work", "annotated_figure"}

func outside[T int | float64](v *T, low, high T) bool {
	return v != nil && !(*v >= low && *v <= high)
}

func (r CropSliceRequest) validate() error {
	if !slices.Contains(cropOperations, r.Operation) || (r.Mode != "" && !slices.Contains(cropModes, r.Mode)) ||
		(r.SourceRoot != "" && !slices.Contains(sourceRoots, r.SourceRoot)) || (r.OutputFormat != "" && !slices.Contains(outputFormats, r.OutputFormat)) {
		return fmt.Errorf("无效的裁图操作或模式 %q %q", r.Operation, r.Mode)
	}
	if outside(r.PaddingRatio, 0, 0.25) || outside(r.MinPadPx, 0, 200) ||
		outside(r.MaxEdge, 64, 4096) || outside(r.MaxWidth, 64, 4096) || outside(r.Quality, 40, 100) ||
		outside(r.Scale, MinZoom, MaxZoom) || outside(r.MaxRegions, 1, MaxSliceRegions) || len(r.Regions) > MaxSliceRegions {
		return errors.New("裁图参数超出允许范围")
	}
	switch r.Operation {
	case FigureCrop, CropAndZoom:
		if r.BBox == nil || r.SourceKey == "" {
			return errors.New("缺少原页或框选坐标")
		}
	case AnswerSlice:
		if len(r.Regions) == 0 {
			return errors.New("缺少作答区域")
		}
		for _, reg := range r.Regions {
			if reg.SourceKey == "" || (reg.SourceRoot != "" && !slices.Contains(sourceRoots, reg.SourceRoot)) ||
				(reg.Kind != "" && !slices.Contains(regionKinds, reg.Kind)) {
				return errors.New("作答区域来源或类型无效")
			}
		}
	}
	return nil
}
