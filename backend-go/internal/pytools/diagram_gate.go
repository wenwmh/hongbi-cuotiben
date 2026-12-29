package pytools

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/png"
	"strings"
)

// CheckedDiagramPNG accepts only a complete inline result from RenderDiagramCode,
// which has already checked the sanitized SVG digest. OCR warnings go to Gate 2.
func (r *DiagramRenderCodeResponse) CheckedDiagramPNG() (image.Image, error) {
	g := r.Gate1
	if len(g.BlockingErrors) > 0 {
		return nil, fmt.Errorf("静态检查未通过：%s", strings.Join(g.BlockingErrors, "，"))
	}
	if !g.Passed || g.PolicyVersion != "gate1-v3" || g.VisibleGeometryCount <= 0 ||
		g.CollisionCount != 0 || len(g.TextCollisions)+len(g.MissingLabels)+len(g.MissingPanels)+len(g.MissingGlyphs) > 0 {
		return nil, errors.New("静态检查未通过，请核对图形、文字碰撞与面板题注")
	}
	if !r.GlyphCoverage.ZeroTofu || len(r.GlyphCoverage.LoadedFonts) == 0 || len(r.GlyphCoverage.MissingChars) > 0 {
		return nil, errors.New("配图字体缺失，请检查特殊符号")
	}
	if r.Landlock != "enforced_zero_fs" || len(r.Gate1Receipt) < MinDiagramGate1ReceiptLen ||
		len(r.Gate1Receipt) > MaxDiagramGate1ReceiptLen || len(r.SVG) > MaxDiagramSVGBytes {
		return nil, errors.New("绘图沙箱隔离或静态检查回执无效")
	}
	raw, err := r.PNGBytes()
	if err != nil || len(raw) != r.OutputBytes {
		return nil, errors.New("绘图预览数据不完整")
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width != r.Width || cfg.Height != r.Height ||
		cfg.Width > 4800 || cfg.Height > 4800 || cfg.Width*cfg.Height > 16_000_000 {
		return nil, errors.New("绘图预览尺寸无效")
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, errors.New("绘图预览 PNG 损坏")
	}
	return img, nil
}
