package aiengine

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"image"
	"image/png"
	"io"
	"slices"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

const gatePolicy = "gate1-v3"
const visualPolicy = "visual-v1"

type Rubric struct {
	Topology   bool   `json:"topology_match"`
	Markers    bool   `json:"markers_match"`
	Labels     bool   `json:"labels_clean"`
	Layout     bool   `json:"panel_layout_match"`
	NoSpoiler  bool   `json:"no_spoiler"`
	Correction string `json:"correction"`
}

func (r Rubric) passed() bool { return r.Topology && r.Markers && r.Labels && r.Layout && r.NoSpoiler }

type candidate struct {
	Source, SVG                                                string
	Job, Gate1, Policy, SVGHash, PNGHash, Comparison, Reviewer string
	Evidence                                                   coverage
	Fonts                                                      []string
	Verdict                                                    Rubric
	Gate2                                                      string
	Failure                                                    string
}

func (e *Engine) sign(values ...any) string {
	mac := hmac.New(sha256.New, e.cfg.ReviewKey)
	mac.Write([]byte(hash(values...)))
	return hex.EncodeToString(mac.Sum(nil))
}

func (e *Engine) seal(p panelData, v candidate) string {
	v.Gate2 = ""
	return e.sign(visualPolicy, p.Tenant, p.Revision, p.ID, p.Run, p.Text, p.Spec, p.Version, v)
}
func (e *Engine) verified(p panelData, v candidate) bool {
	return v.Verdict.passed() && v.Gate1 != "" && v.Policy == gatePolicy && v.SVGHash == digest([]byte(v.SVG)) &&
		v.Reviewer != "" && v.Comparison != "" && v.Evidence.Page == p.Spec.Page &&
		hmac.Equal([]byte(v.Gate2), []byte(e.seal(p, v)))
}

func expectedPanels(p Panel) []string {
	if p.Label == "" {
		return nil
	}
	return []string{p.Label}
}

// py-tools checks omissions. Check extra points and captions across group
// boundaries and join all spans of each printed label before matching.
func exactLabels(svg string, p Panel) bool {
	return visitLabels(svg, func(s string) bool { return validLabelText(s, p) })
}

func visitLabels(svg string, accept func(string) bool) bool {
	decoder := xml.NewDecoder(strings.NewReader(svg))
	var text strings.Builder
	textDepth := 0
	seenSVG := false
	for {
		token, err := decoder.Token()
		if err == io.EOF {
			return seenSVG && textDepth == 0
		}
		if err != nil {
			return false
		}
		switch node := token.(type) {
		case xml.StartElement:
			if !seenSVG {
				if node.Name.Local != "svg" {
					return false
				}
				seenSVG = true
			}
			if node.Name.Local == "text" {
				if textDepth == 0 {
					text.Reset()
				}
				textDepth++
			}
		case xml.CharData:
			if textDepth > 0 {
				text.Write(node)
			}
		case xml.EndElement:
			if node.Name.Local != "text" {
				continue
			}
			textDepth--
			if textDepth == 0 && !accept(text.String()) {
				return false
			}
		}
	}
}

func validLabelText(s string, p Panel) bool {
	if strings.ContainsAny(s, "\\^_") {
		return false
	}
	for _, point := range printedPoint.FindAllString(s, -1) {
		if !slices.Contains(p.Labels, point) && !slices.Contains(p.Labels, s) {
			return false
		}
	}
	for _, title := range caption.FindAllString(s, -1) {
		if normalize(p.Label) != normalize(title) {
			return false
		}
	}
	return true
}

func gateImage(r *pytools.DiagramRenderCodeResponse, p Panel) ([]byte, error) {
	g := r.Gate1
	if !g.Passed || g.PolicyVersion != gatePolicy || g.VisibleGeometryCount <= 0 || g.CollisionCount != 0 ||
		len(g.BlockingErrors)+len(g.MissingGlyphs)+len(g.MissingLabels)+len(g.MissingPanels)+len(g.TextCollisions)+len(r.GlyphCoverage.MissingChars) > 0 ||
		r.Landlock != "enforced_zero_fs" || !r.GlyphCoverage.ZeroTofu || len(r.GlyphCoverage.LoadedFonts) == 0 ||
		len(r.Gate1Receipt) < pytools.MinDiagramGate1ReceiptLen || len(r.Gate1Receipt) > pytools.MaxDiagramGate1ReceiptLen ||
		len(r.SVG) > pytools.MaxDiagramSVGBytes || !exactLabels(r.SVG, p) {
		return nil, ErrReview
	}
	b, err := r.PNGBytes()
	if err != nil || len(b) != r.OutputBytes {
		return nil, ErrEvidence
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(b))
	if err != nil || cfg.Width != r.Width || cfg.Height != r.Height || cfg.Width > maxPixels/cfg.Height {
		return nil, ErrEvidence
	}
	return b, nil
}

func (t *task) render(ctx context.Context, key string, p Panel, v *candidate) ([]byte, error) {
	if t.cfg.Tools == nil || len(v.Source) > pytools.MaxDiagramCodeBytes || v.Source == "" {
		return nil, ErrInvalid
	}
	req := pytools.DiagramRenderCodeRequest{TenantID: t.actor.Tenant, JobID: t.id, Code: v.Source,
		ExpectedLabels: p.Labels, ExpectedPanels: expectedPanels(p)}
	var img []byte
	err := t.call(ctx, key+".render", draw, hash(req), func(c context.Context) (string, int64, error) {
		r, err := t.cfg.Tools.RenderDiagramCode(c, req)
		if err != nil {
			return "", 0, err
		}
		img, err = gateImage(r, p)
		if err != nil {
			v.Failure = "静态检查未通过：" + strings.Join(r.Gate1.BlockingErrors, ",")
			return r.SanitizedSHA256, 0, err
		}
		v.SVG, v.Gate1, v.Policy = r.SVG, r.Gate1Receipt, r.Gate1.PolicyVersion
		v.Fonts, v.SVGHash, v.PNGHash = r.GlyphCoverage.LoadedFonts, r.SanitizedSHA256, digest(img)
		return hash(v.SVGHash, v.PNGHash, v.Gate1), 0, nil
	})
	return img, err
}

// Revalidate the opaque Gate 1 signature with its issuer against the exact
// signed bytes, owner and requirements. The print proof is never persisted.
func (t *task) proof(ctx context.Context, key string, p Panel, v candidate) error {
	if t.cfg.Tools == nil {
		return ErrUnavailable
	}
	req := pytools.PDFRenderSVGRequest{TenantID: t.actor.Tenant, JobID: v.Job, SVG: v.SVG, Gate1Receipt: v.Gate1,
		ExpectedSHA256: v.SVGHash, ExpectedLabels: p.Labels, ExpectedPanels: expectedPanels(p), ExpectedPolicyVersion: gatePolicy}
	return t.call(ctx, key+".proof", "verify_gate1", hash(req), func(c context.Context) (string, int64, error) {
		r, err := t.cfg.Tools.RenderApprovedSVGToVectorPDF(c, req)
		if err != nil {
			return "", 0, err
		}
		if !r.GlyphCoverage.ZeroTofu || !slices.Equal(r.GlyphCoverage.LoadedFonts, v.Fonts) {
			return "", 0, ErrReview
		}
		b, err := r.DecodedPDFBytes()
		if err != nil || len(b) != r.PDFBytes || !bytes.HasPrefix(b, []byte("%PDF-")) {
			return "", 0, ErrReview
		}
		return digest(b), 0, nil
	})
}

func (t *task) critique(ctx context.Context, key string, p panelData, left image.Image, right []byte, v *candidate) error {
	img, err := png.Decode(bytes.NewReader(right))
	if err != nil {
		return err
	}
	if !visible(img) {
		return ErrEvidence
	}
	comparison, err := encode(pair(left, img))
	if err != nil {
		return err
	}
	rubric := tool(review, "独立对照左侧未擦除原卷和右侧成品，逐项检查拓扑点序、虚实与角标、标签、面板题注顺序、无剧透辅助线。不确定填 false 并给修正建议。",
		map[string]string{"topology_match": "boolean", "markers_match": "boolean", "labels_clean": "boolean",
			"panel_layout_match": "boolean", "no_spoiler": "boolean", "correction": "string"})
	turn := Turn{Role: review, Prompt: p.Text, Images: [][]byte{comparison}, Tools: []agent.ToolDef{rubric}}
	v.Comparison = digest(comparison)
	if err = t.ask(ctx, key+".critic", t.cfg.Critic, turn, nil, &v.Verdict); err != nil {
		return err
	}
	v.Reviewer = t.cfg.Critic.ID()
	if !v.Verdict.passed() {
		v.Failure = fmt.Sprintf("核对点线、标记、标签、面板和辅助线：%s", v.Verdict.Correction)
		return nil
	}
	if err = t.proof(ctx, key, p.Spec, *v); err != nil {
		return err
	}
	v.Gate2 = t.seal(p, *v)
	return nil
}
