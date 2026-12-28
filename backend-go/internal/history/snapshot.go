package history

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"golang.org/x/text/unicode/norm"
)

// These allowlisted types describe the stored assignment format, not the
// student response. FigureKey is private even on a returned assignment.
type OptionText struct {
	Key       string  `json:"key"`
	Label     string  `json:"label"`
	Text      string  `json:"text"`
	FigureSVG *string `json:"figureSvg"`
}

type SnapshotText struct {
	No           string   `json:"no"`
	StemLatex    string   `json:"stemLatex"`
	OptionsJSON  []string `json:"optionsJson"`
	OptionLayout string   `json:"optionLayout"`
	FigureKind   string   `json:"figureKind"`
	FigureSVG    *string  `json:"figureSvg"`
}

type StoredOption struct {
	OptionText
	FigureKey string `json:"figureKey,omitempty"`
}

type StoredBody struct {
	SnapshotText
	StructuredOptions []StoredOption `json:"structuredOptions"`
	FigureKey         string         `json:"figureKey,omitempty"`
}

type StoredPart struct {
	ID string `json:"id"`
	StoredBody
}

type StoredQuestion struct {
	Index      int   `json:"index"`
	OrderIndex int32 `json:"orderIndex"`
	StoredBody
	Parts    []StoredPart `json:"parts"`
	Solution *Solution    `json:"-"`
}

func snapshotVector(svg *string, sanitize func(string) string) *string {
	if svg != nil {
		if safe := sanitize(*svg); safe != "" {
			return &safe
		}
	}
	return nil
}

// Apply the same policy to old snapshots on every read, including direct
// figure URLs. Old evidence keys must never be reachable through a snapshot.
func (q *StoredQuestion) EnforceVectorPolicy(sanitize func(string) string) error {
	vectorOnly := figurepolicy.VectorOnly(q.FigureKind)
	hasChildVector := false
	for i := range q.Parts {
		part := &q.Parts[i]
		if !vectorOnly && !figurepolicy.VectorOnly(part.FigureKind) {
			continue
		}
		options, err := part.checkVectorMedia(sanitize)
		if err != nil {
			return err
		}
		if part.FigureSVG == nil && figurepolicy.RequiresPartVector(part.FigureKind, options) {
			return errors.New("小问缺少矢量图")
		}
		hasChildVector = hasChildVector || options || part.FigureSVG != nil
	}
	if vectorOnly {
		options, err := q.checkVectorMedia(sanitize)
		if err != nil {
			return err
		}
		if q.FigureSVG == nil && figurepolicy.RequiresStemVector(q.StemLatex, options || hasChildVector) {
			return errors.New("数理配图缺失，请先完成矢量重绘")
		}
	}
	return nil
}

func (b *StoredBody) checkVectorMedia(sanitize func(string) string) (bool, error) {
	b.FigureSVG = snapshotVector(b.FigureSVG, sanitize)
	embedded := b.OptionLayout == "in_stem_figure"
	if (b.FigureKey != "" || embedded) && b.FigureSVG == nil {
		return false, errors.New("数理配图缺失，请先完成矢量重绘")
	}
	b.FigureKey = ""
	hasOptions := false
	for i := range b.StructuredOptions {
		o := &b.StructuredOptions[i]
		o.FigureSVG = snapshotVector(o.FigureSVG, sanitize)
		if !embedded && (o.FigureKey != "" || strings.TrimSpace(o.Text) == "") && o.FigureSVG == nil {
			return false, errors.New("选项矢量图缺失，请先完成重绘")
		}
		o.FigureKey = ""
		hasOptions = hasOptions || (!embedded && o.FigureSVG != nil)
	}
	return hasOptions, nil
}

func (q StoredQuestion) FigureStorageKey(partID, optionKey string) string {
	if partID == "" {
		return q.StoredBody.optionOrStemKey(optionKey)
	}
	for _, part := range q.Parts {
		if part.ID == partID {
			return part.optionOrStemKey(optionKey)
		}
	}
	return ""
}

func (body StoredBody) optionOrStemKey(optionKey string) string {
	if optionKey == "" {
		return body.FigureKey
	}
	for _, opt := range body.StructuredOptions {
		if opt.Key == optionKey {
			return opt.FigureKey
		}
	}
	return ""
}

var partID = regexp.MustCompile("^[a-zA-Z0-9_-]{1,128}$")

// Snapshot decodes only the unique entry found by the authorized attempt query.
// Historical bodies are atomic. Never fill absent fields from the live bank.
func (a Attempt) Snapshot(sanitize func(string) string) *StoredQuestion {
	var q StoredQuestion
	if a.AssignmentID == nil || json.Unmarshal(a.snapshot, &q) != nil || len(q.Parts) > 20 {
		return nil
	}
	if q.EnforceVectorPolicy(sanitize) != nil || !q.StoredBody.prepare(a.ShowAnswers, sanitize, 20) {
		return nil
	}
	ids, numbers := map[string]bool{}, map[string]bool{}
	for i := range q.Parts {
		part := &q.Parts[i]
		no := strings.Trim(norm.NFKC.String(part.No), " 第题.、")
		if !partID.MatchString(part.ID) || ids[part.ID] || no == "" || numbers[no] || utf8.RuneCountInString(part.No) > 64 {
			return nil
		}
		if !part.prepare(a.ShowAnswers, sanitize, 40) {
			return nil
		}
		ids[part.ID], numbers[no] = true, true
	}
	if a.sameVersion && a.ShowAnswers && len(a.releasedSolution) > 0 {
		q.Solution = q.matchSolution(a.releasedSolution)
	}
	return &q
}

// NeedsFallback distinguishes ordinary assignments without a snapshot from
// an unknown revision or a snapshot that failed unique matching or validation.
func (a Attempt) NeedsFallback(snapshot *StoredQuestion) bool {
	return a.ResultID != "" && snapshot == nil && (!a.sameVersion || a.hasSnapshot)
}

func (b *StoredBody) prepare(showAnswers bool, sanitize func(string) string, maxOptions int) bool {
	if strings.TrimSpace(b.StemLatex) == "" || len(b.OptionsJSON) > maxOptions || len(b.StructuredOptions) > 20 {
		return false
	}
	switch b.OptionLayout {
	case "":
		b.OptionLayout = "auto"
	case "auto", "inline-4", "grid-2", "list", "in_stem_figure":
	default:
		return false
	}
	switch b.FigureKind {
	case "":
		b.FigureKind = "none"
	case "none", "illustration", "geometry", "function_plot", "chart", "circuit":
	default:
		return false
	}
	if b.OptionsJSON == nil {
		b.OptionsJSON = []string{}
	}
	for _, text := range b.OptionsJSON {
		if strings.TrimSpace(text) == "" {
			return false
		}
	}
	media := func(key string, svg *string) (string, *string) {
		if !showAnswers || figurepolicy.ReusableImageKey(b.FigureKind, &key) == nil {
			key = ""
		}
		return key, snapshotVector(svg, sanitize)
	}
	b.FigureKey, b.FigureSVG = media(b.FigureKey, b.FigureSVG)
	if b.OptionLayout == "in_stem_figure" && b.FigureKey == "" && b.FigureSVG == nil {
		return false
	}
	keys := map[string]bool{}
	for i := range b.StructuredOptions {
		opt := &b.StructuredOptions[i]
		if opt.Key == "" && opt.FigureKey == "" {
			opt.Key = opt.Label
		}
		key := strings.ToUpper(strings.TrimSpace(opt.Key))
		if key == "" || utf8.RuneCountInString(key) > 16 || keys[key] {
			return false
		}
		keys[key] = true
		opt.FigureKey, opt.FigureSVG = media(opt.FigureKey, opt.FigureSVG)
		if b.OptionLayout != "in_stem_figure" && strings.TrimSpace(opt.Text) == "" && opt.FigureKey == "" && opt.FigureSVG == nil {
			return false
		}
	}
	return true
}

func (b StoredBody) Kind() string {
	if len(b.OptionsJSON) > 0 || len(b.StructuredOptions) > 0 || b.OptionLayout == "in_stem_figure" {
		return "choice"
	}
	return "written"
}
