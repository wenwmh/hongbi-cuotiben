package exports

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

type pyToolsCropSliceRequest struct {
	Operation    string `json:"operation"`
	SVGText      string `json:"svg_text"`
	OutputRelKey string `json:"output_rel_key"`
	OutputFormat string `json:"output_format"`
	MaxEdge      int    `json:"max_edge"`
}

type pyToolsCropSliceResponse struct {
	Operation     string `json:"operation"`
	OutputRelPath string `json:"output_rel_path"`
	Width         int    `json:"width"`
	Height        int    `json:"height"`
	MIME          string `json:"mime"`
	Bytes         int64  `json:"bytes"`
}

// CanRasterizeSVG reports whether a py-tools sandbox client is configured for SVG -> PNG rendering.
func (t *PureGoTranscoder) CanRasterizeSVG() bool {
	return t != nil && t.pyTools != nil && strings.TrimSpace(t.workDir) != ""
}

// SVGToPNG rasterizes an already-sanitized SVG into a flat white-background PNG
// using the read-only py-tools /v2/image/crop-slice (transcode_for_latex) operator.
func (t *PureGoTranscoder) SVGToPNG(ctx context.Context, cleanSVG string) ([]byte, error) {
	if cleanSVG == "" || len(cleanSVG) > maxSVGBytes {
		return nil, errors.New("invalid svg input")
	}
	if !t.CanRasterizeSVG() {
		return nil, errors.New("svg rasterization unavailable without py-tools client")
	}

	release, err := t.acquireSem(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	tctx, cancel := context.WithTimeout(ctx, transcodeTimeout)
	defer cancel()

	relKey := "exports-svg/" + uuid.NewString() + ".png"
	defer removeWorkFile(t.workDir, relKey)
	req := pyToolsCropSliceRequest{
		Operation:    "transcode_for_latex",
		SVGText:      cleanSVG,
		OutputRelKey: relKey,
		OutputFormat: "png",
		MaxEdge:      MaxRasterEdge,
	}
	var resp pyToolsCropSliceResponse
	if err := t.pyTools.PostJSON(tctx, "/v2/image/crop-slice", req, &resp); err != nil {
		return nil, fmt.Errorf("py-tools svg rasterize: %w", err)
	}

	outRel := strings.TrimSpace(resp.OutputRelPath)
	if outRel != "" && outRel != relKey {
		return nil, fmt.Errorf("py-tools output path mismatch: got %q want %q", outRel, relKey)
	}
	if err := storage.ValidateKey(relKey); err != nil {
		return nil, fmt.Errorf("invalid py-tools output path: %w", err)
	}

	pngBytes, err := readAndRemoveWorkFile(t.workDir, relKey, MaxFigureBytes)
	if err != nil {
		return nil, fmt.Errorf("read py-tools png output: %w", err)
	}
	if !isValidPNG(pngBytes) {
		return nil, errors.New("py-tools output is not a valid png")
	}
	if _, _, err := CheckRasterConfig(bytes.NewReader(pngBytes)); err != nil {
		return nil, err
	}
	return pngBytes, nil
}

func readAndRemoveWorkFile(workDir, relKey string, maxBytes int64) ([]byte, error) {
	root, err := os.OpenRoot(workDir)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	parts := strings.Split(relKey, "/")
	cur := root
	owned := false
	for _, seg := range parts[:len(parts)-1] {
		st, statErr := cur.Lstat(seg)
		if statErr != nil {
			if owned {
				_ = cur.Close()
			}
			return nil, statErr
		}
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			if owned {
				_ = cur.Close()
			}
			return nil, storage.ErrSymlinkViolation
		}
		next, openErr := cur.OpenRoot(seg)
		if owned {
			_ = cur.Close()
		}
		if openErr != nil {
			return nil, openErr
		}
		cur = next
		owned = true
	}
	if owned {
		defer cur.Close()
	}

	base := parts[len(parts)-1]
	defer func() { _ = cur.Remove(base) }()

	lst, err := cur.Lstat(base)
	if err != nil {
		return nil, err
	}
	if lst.Mode()&os.ModeSymlink != 0 || !lst.Mode().IsRegular() {
		return nil, storage.ErrSymlinkViolation
	}
	if lst.Size() <= 0 || lst.Size() > maxBytes {
		return nil, storage.ErrByteBudget
	}
	f, err := cur.Open(base)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, storage.ErrByteBudget
	}
	return data, nil
}

func removeWorkFile(workDir, relKey string) {
	if strings.TrimSpace(workDir) == "" || storage.ValidateKey(relKey) != nil {
		return
	}
	root, err := os.OpenRoot(workDir)
	if err != nil {
		return
	}
	defer root.Close()

	parts := strings.Split(relKey, "/")
	cur := root
	owned := false
	for _, seg := range parts[:len(parts)-1] {
		st, statErr := cur.Lstat(seg)
		if statErr != nil || st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			if owned {
				_ = cur.Close()
			}
			return
		}
		next, openErr := cur.OpenRoot(seg)
		if owned {
			_ = cur.Close()
		}
		if openErr != nil {
			return
		}
		cur = next
		owned = true
	}
	if owned {
		defer cur.Close()
	}
	base := parts[len(parts)-1]
	if lst, err := cur.Lstat(base); err == nil && lst.Mode()&os.ModeSymlink == 0 && lst.Mode().IsRegular() {
		_ = cur.Remove(base)
	}
}
