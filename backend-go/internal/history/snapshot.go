package history

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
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

// Review fields belong to frozen storage only, never to student text DTOs.
type FigureReview struct {
	FigureSpoiler     bool `json:"figureSpoiler,omitempty"`
	FigureNeedsReview bool `json:"figureNeedsReview,omitempty"`
	FigurePending     bool `json:"figurePending,omitempty"`
}

func (r FigureReview) Pending() bool {
	return r.FigureSpoiler || r.FigureNeedsReview || r.FigurePending
}

type StoredOption struct {
	FigureReview
	OptionText
	FigureKey string `json:"figureKey,omitempty"`
}

type StoredBody struct {
	FigureReview
	SnapshotText
	StructuredOptions []StoredOption `json:"structuredOptions"`
	FigureKey         string         `json:"figureKey,omitempty"`
}

type StoredPart struct {
	ID string `json:"id"`
	StoredBody
}

type StoredQuestion struct {
	PaperItemID string `json:"paperItemId,omitempty"`
	PoolStatus  string `json:"poolStatus,omitempty"`
	Index       int    `json:"index"`
	OrderIndex  int32  `json:"orderIndex"`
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

// Legacy Word imports auto-verified every image. Neither those keys nor
// free-grading evidence have a reliable review record.
func UnreviewedBitmap(key string) bool {
	key = strings.TrimSpace(key)
	return strings.Contains(key, "/figures/docx-") || figurepolicy.ReusableImageKey("", &key) == nil
}

func (b *StoredBody) pendingMedia() bool {
	if b.Pending() {
		return true
	}
	for _, opt := range b.StructuredOptions {
		if opt.Pending() {
			return true
		}
	}
	return false
}

func (b *StoredBody) restrictBitmaps(approved bool) bool {
	blocked := false
	filter := func(key string) string {
		if key != "" && (!approved || UnreviewedBitmap(key)) {
			blocked = true
			return ""
		}
		return key
	}
	b.FigureKey = filter(b.FigureKey)
	for i := range b.StructuredOptions {
		opt := &b.StructuredOptions[i]
		opt.FigureKey = filter(opt.FigureKey)
	}
	return blocked
}

// PublicationProblems validates every part before committing any snapshot.
func (q *StoredQuestion) PublicationProblems(sanitize func(string) string) []string {
	return q.checkMedia(sanitize, true, false)
}

// The caller may authorize a legacy snapshot from a formal paper or released
// feedback. Explicit review states and unsafe storage keys always take priority.
func (q *StoredQuestion) EnforceVectorPolicy(sanitize func(string) string, allowLegacy bool) error {
	if issues := q.checkMedia(sanitize, false, allowLegacy); len(issues) != 0 {
		return errors.New(strings.Join(issues, "；"))
	}
	return nil
}

func (q *StoredQuestion) checkMedia(sanitize func(string) string, publishing, allowLegacy bool) []string {
	var problems []string
	no := strings.Trim(norm.NFKC.String(q.No), " 第题.、")
	if no == "" {
		no = fmt.Sprint(q.Index + 1)
	}
	approved := q.PoolStatus == "verified" || q.PoolStatus == "" && allowLegacy
	vectorOnly := figurepolicy.VectorOnly(q.FigureKind)
	check := func(b *StoredBody, label string, children bool) bool {
		prefix := "第 " + label + " 题"
		stem := strings.TrimSpace(b.StemLatex)
		isPart := b != &q.StoredBody
		if publishing && domainpolicy.IsPlaceholderStem(b.StemLatex, b.No) {
			problems = append(problems, prefix+"缺少题干")
		}
		pending := b.pendingMedia()
		if !vectorOnly && !figurepolicy.VectorOnly(b.FigureKind) {
			blocked := b.restrictBitmaps(approved && !pending && !q.Pending())
			if publishing && (blocked || pending) {
				problems = append(problems, prefix+"配图待审核")
			}
			return false
		}
		options, err := b.checkVectorMedia(sanitize)
		required := figurepolicy.RequiresStemVector(stem, options || children)
		if isPart {
			required = figurepolicy.RequiresPartVector(b.FigureKind, options)
		}
		if err != nil {
			problems = append(problems, prefix+err.Error())
		} else if b.FigureSVG == nil && required {
			problems = append(problems, prefix+"缺少已核准的矢量配图")
		} else if publishing && (pending || !approved && (b.FigureSVG != nil || options)) {
			problems = append(problems, prefix+"配图待审核")
		}
		return options || b.FigureSVG != nil
	}
	hasChildVector := false
	for i := range q.Parts {
		part := &q.Parts[i]
		num := strings.Trim(norm.NFKC.String(part.No), " ()第题.、")
		if num == "" {
			num = fmt.Sprint(i + 1)
		}
		if check(&part.StoredBody, no+"("+num+")", false) {
			hasChildVector = true
		}
	}
	check(&q.StoredBody, no, hasChildVector)
	if publishing && len(problems) == 0 && q.PoolStatus == "incomplete" {
		problems = append(problems, "第 "+no+" 题内容不完整，请先审校")
	}
	return problems
}

func (b *StoredBody) checkVectorMedia(sanitize func(string) string) (bool, error) {
	b.FigureSVG = snapshotVector(b.FigureSVG, sanitize)
	embedded := b.OptionLayout == "in_stem_figure"
	if (b.FigureKey != "" || embedded) && b.FigureSVG == nil {
		return false, errors.New("缺少已核准的矢量配图，请先完成矢量重绘")
	}
	b.FigureKey = ""
	hasOptions := false
	for i := range b.StructuredOptions {
		o := &b.StructuredOptions[i]
		o.FigureSVG = snapshotVector(o.FigureSVG, sanitize)
		if !embedded && (o.FigureKey != "" || strings.TrimSpace(o.Text) == "") && o.FigureSVG == nil {
			return false, fmt.Errorf("选项 %s 缺少已核准的矢量配图，请先完成重绘", o.Key)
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
	if q.EnforceVectorPolicy(sanitize, a.ShowAnswers) != nil || !q.StoredBody.prepare(a.ShowAnswers, sanitize, 20) {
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
