package assets

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

const MaxAnswerRegions = 24

// New slices are stored only after all input regions pass coverage checks.
// A legacy composite may contain only its first three regions.
const CoveredSliceSuffix = "-covered.webp"

const sliceBatchSize = 6

// BuildAnswerSlice takes bounded, lossless intermediate crops and commits only
// the final WebP to the legacy single-key caller. Work paths are request-local.
func BuildAnswerSlice(ctx context.Context, py *pytools.Client, workDir string, req pytools.CropSliceRequest, limit int64, logger *slog.Logger) ([]byte, error) {
	if len(req.Regions) == 0 || len(req.Regions) > MaxAnswerRegions {
		return nil, fmt.Errorf("作答区域数量应为 1 至 %d", MaxAnswerRegions)
	}
	req.Operation = pytools.AnswerSlice
	var paths []string
	defer func() {
		for _, path := range paths {
			RemoveWorkPath(workDir, path, false, logger)
		}
	}()
	render := func(batch []pytools.AnswerSliceRegion, format string) (*pytools.CropSliceResponse, error) {
		count := len(batch)
		req.MaxRegions = &count
		req.Regions = batch
		req.OutputFormat = format
		req.OutputRelKey = "slices/" + uuid.NewString() + "." + format
		paths = append(paths, req.OutputRelKey)
		resp, err := py.ImageCropSlice(ctx, req)
		if err != nil {
			return nil, err
		}
		if err := verifyCoverage(resp, count); err != nil {
			return nil, err
		}
		return resp, nil
	}
	regions := req.Regions
	if len(regions) > sliceBatchSize {
		var sheets []pytools.AnswerSliceRegion
		for len(regions) > 0 {
			n := min(sliceBatchSize, len(regions))
			part, err := render(regions[:n], "png")
			if err != nil {
				return nil, err
			}
			sheets = append(sheets, pytools.AnswerSliceRegion{SourceKey: part.OutputRelPath, SourceRoot: "work", BBox: [4]float64{0, 0, 1000, 1000}, Kind: "work"})
			regions = regions[n:]
		}
		regions = sheets
		req.PaddingRatio, req.MinPadPx = new(float64), new(int)
	}
	out, err := render(regions, "webp")
	if err != nil {
		return nil, err
	}
	data, err := ReadWorkFileLimited(workDir, req.OutputRelKey, out.OutputRelPath, true, limit)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) != out.Bytes {
		return nil, errors.New("作答切片大小与回执不符")
	}
	return data, nil
}

func verifyCoverage(resp *pytools.CropSliceResponse, count int) error {
	missing := errors.New("作答切片覆盖不完整，请核对原页和框选区域")
	if len(resp.Coverage) != resp.RegionCount {
		return missing
	}
	seen := make([]bool, count)
	previous := -1
	for _, group := range resp.Coverage {
		if len(group) == 0 || group[0] <= previous {
			return missing
		}
		previous = group[0]
		for _, i := range group {
			if i < 0 || i >= count || seen[i] {
				return missing
			}
			seen[i] = true
		}
	}
	for _, covered := range seen {
		if !covered {
			return missing
		}
	}
	return nil
}
