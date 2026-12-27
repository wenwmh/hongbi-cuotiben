package classroom

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// Keep the database and student representations distinct. Neither carries
// arbitrary JSON from the question bank, even inside options or parts.
type snapshotOptionText struct {
	Key       string  `json:"key"`
	Label     string  `json:"label"`
	Text      string  `json:"text"`
	FigureSVG *string `json:"figureSvg"`
}

type snapshotText struct {
	No           string   `json:"no"`
	StemLatex    string   `json:"stemLatex"`
	OptionsJSON  []string `json:"optionsJson"`
	OptionLayout string   `json:"optionLayout"`
	FigureKind   string   `json:"figureKind"`
	FigureSVG    *string  `json:"figureSvg"`
}

type storedOption struct {
	snapshotOptionText
	FigureKey string `json:"figureKey,omitempty"`
}

type storedBody struct {
	snapshotText
	StructuredOptions []storedOption `json:"structuredOptions"`
	FigureKey         string         `json:"figureKey,omitempty"`
}

type storedPart struct {
	ID string `json:"id"`
	storedBody
}

type storedQuestion struct {
	Index      int   `json:"index"`
	OrderIndex int32 `json:"orderIndex"`
	storedBody
	Parts []storedPart `json:"parts"`
}

type snapshotOption struct {
	snapshotOptionText
	FigureImageURL *string `json:"figureImageUrl"`
}

type snapshotBody struct {
	snapshotText
	StructuredOptions []snapshotOption `json:"structuredOptions"`
	FigureImageURL    *string          `json:"figureImageUrl"`
}

type snapshotPart struct {
	ID string `json:"id"`
	snapshotBody
}

type snapshotQuestion struct {
	Index      int   `json:"index"`
	OrderIndex int32 `json:"orderIndex"`
	snapshotBody
	Parts []snapshotPart `json:"parts"`
}

type sourceOption struct {
	snapshotOptionText
	ContentLatex   string `json:"contentLatex"`
	FigureImageKey string `json:"figureImageKey"`
}

type sourcePart struct {
	snapshotText
	ID                string         `json:"id"`
	PartNo            string         `json:"partNo"`
	FigureImageKey    string         `json:"figureImageKey"`
	StructuredOptions []sourceOption `json:"structuredOptions"`
}

func projectBody(body snapshotText, options []sourceOption, key string) storedBody {
	if body.OptionsJSON == nil {
		body.OptionsJSON = []string{}
	}
	body.OptionLayout = firstNonEmpty(body.OptionLayout, "auto")
	body.FigureKind = firstNonEmpty(body.FigureKind, "none")
	out := storedBody{snapshotText: body, FigureKey: key, StructuredOptions: make([]storedOption, 0, len(options))}
	for _, opt := range options {
		opt.Text = firstNonEmpty(opt.Text, opt.ContentLatex)
		opt.Label = firstNonEmpty(opt.Label, opt.Key)
		out.StructuredOptions = append(out.StructuredOptions, storedOption{opt.snapshotOptionText, opt.FigureImageKey})
	}
	return out
}

func snapshotFigureKeys(questions []storedQuestion) []string {
	var keys []string
	seen := make(map[string]bool)
	add := func(key string) {
		if key != "" && !seen[key] {
			seen[key] = true
			keys = append(keys, key)
		}
	}
	collect := func(body storedBody) {
		add(body.FigureKey)
		for _, option := range body.StructuredOptions {
			add(option.FigureKey)
		}
	}
	for _, question := range questions {
		collect(question.storedBody)
		for _, part := range question.Parts {
			collect(part.storedBody)
		}
	}
	return keys
}

// Apply the same policy to old snapshots on every read, including direct
// figure URLs. Old evidence keys must never be reachable through a snapshot.
func snapshotVector(svg *string) *string {
	if safe := exports.SanitizeSVG(deref(svg)); safe != "" {
		return &safe
	}
	return nil
}

func (q *storedQuestion) enforceVectorPolicy() error {
	vectorOnly := figurepolicy.VectorOnly(q.FigureKind)
	check := func(b *storedBody, required bool) error {
		if !vectorOnly && !figurepolicy.VectorOnly(b.FigureKind) {
			return nil
		}
		b.FigureSVG = snapshotVector(b.FigureSVG)
		if (required || b.FigureKey != "" || b.OptionLayout == "in_stem_figure") && deref(b.FigureSVG) == "" {
			return errConflict("数理配图缺失，请先完成矢量重绘")
		}
		b.FigureKey = ""
		for i := range b.StructuredOptions {
			o := &b.StructuredOptions[i]
			o.FigureSVG = snapshotVector(o.FigureSVG)
			if b.OptionLayout != "in_stem_figure" && (o.FigureKey != "" || o.Text == "") && deref(o.FigureSVG) == "" {
				return errConflict("选项矢量图缺失，请先完成重绘")
			}
			o.FigureKey = ""
		}
		return nil
	}
	if err := check(&q.storedBody, len(q.Parts) == 0 && len(q.StructuredOptions) == 0); err != nil {
		return err
	}
	for i := range q.Parts {
		if err := check(&q.Parts[i].storedBody, false); err != nil {
			return err
		}
	}
	return nil
}

func buildQuestionSnapshot(ctx context.Context, q *sqlcgen.Queries, paperID, ownerID string) ([]byte, []string, error) {
	rows, err := q.ListSnapshotQuestions(ctx, sqlcgen.ListSnapshotQuestionsParams{PaperID: paperID, OwnerID: ownerID})
	if err != nil || len(rows) == 0 {
		return nil, nil, err
	}
	out := make([]storedQuestion, 0, len(rows))
	for i, row := range rows {
		if row.PoolStatus == "incomplete" {
			return nil, nil, errConflict("题目内容或矢量配图缺失，请先完成审校")
		}
		body := snapshotText{No: row.No, StemLatex: row.StemLatex, OptionLayout: row.OptionLayout, FigureKind: row.FigureKind, FigureSVG: row.FigureSvg}
		var opts []sourceOption
		var parts []sourcePart
		if err := json.Unmarshal(row.OptionsJson, &body.OptionsJSON); err != nil {
			return nil, nil, err
		}
		if err := json.Unmarshal(row.StructuredOptions, &opts); err != nil {
			return nil, nil, err
		}
		if err := json.Unmarshal(row.Parts, &parts); err != nil {
			return nil, nil, err
		}
		question := storedQuestion{Index: i, OrderIndex: row.OrderIndex,
			storedBody: projectBody(body, opts, deref(row.FigureImageKey)), Parts: make([]storedPart, 0, len(parts))}
		for _, part := range parts {
			part.No = firstNonEmpty(part.No, part.PartNo)
			question.Parts = append(question.Parts, storedPart{part.ID, projectBody(part.snapshotText, part.StructuredOptions, part.FigureImageKey)})
		}
		if err := question.enforceVectorPolicy(); err != nil {
			return nil, nil, err
		}
		out = append(out, question)
	}
	raw, err := json.Marshal(out)
	return raw, snapshotFigureKeys(out), err
}

func readQuestionSnapshot(raw []byte) ([]storedQuestion, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var questions []storedQuestion
	err := json.Unmarshal(raw, &questions)
	for i := range questions {
		if e := questions[i].enforceVectorPolicy(); e != nil {
			return nil, e
		}
	}
	return questions, err
}

func (body storedBody) studentView(base, partID string) snapshotBody {
	imageURL := func(key, optionKey string) *string {
		if key == "" {
			return nil
		}
		params := url.Values{}
		if partID != "" {
			params.Set("partId", partID)
		}
		if optionKey != "" {
			params.Set("optionKey", optionKey)
		}
		path := base
		if len(params) > 0 {
			path += "?" + params.Encode()
		}
		return &path
	}
	out := snapshotBody{snapshotText: body.snapshotText, FigureImageURL: imageURL(body.FigureKey, ""),
		StructuredOptions: make([]snapshotOption, 0, len(body.StructuredOptions))}
	if out.OptionsJSON == nil {
		out.OptionsJSON = []string{}
	}
	for _, opt := range body.StructuredOptions {
		out.StructuredOptions = append(out.StructuredOptions, snapshotOption{opt.snapshotOptionText, imageURL(opt.FigureKey, opt.Key)})
	}
	return out
}

func studentQuestionSnapshot(a sqlcgen.Assignment) ([]snapshotQuestion, error) {
	questions, err := readQuestionSnapshot(a.QuestionSnapshot)
	if err != nil {
		return nil, err
	}
	out := make([]snapshotQuestion, 0, len(questions))
	for i, q := range questions {
		base := "/api/student/assignments/" + url.PathEscape(a.ID) + "/snapshot-figures/" + strconv.Itoa(i)
		view := snapshotQuestion{Index: i, OrderIndex: q.OrderIndex, snapshotBody: q.studentView(base, ""), Parts: make([]snapshotPart, 0, len(q.Parts))}
		for _, part := range q.Parts {
			view.Parts = append(view.Parts, snapshotPart{part.ID, part.studentView(base, part.ID)})
		}
		out = append(out, view)
	}
	return out, nil
}

func (q storedQuestion) figureKey(partID, optionKey string) string {
	if partID == "" {
		return q.storedBody.optionOrStemKey(optionKey)
	}
	for _, part := range q.Parts {
		if part.ID == partID {
			return part.optionOrStemKey(optionKey)
		}
	}
	return ""
}

func (body storedBody) optionOrStemKey(optionKey string) string {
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

func (s *Service) handleStudentSnapshotFigure(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	id, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	a, err := s.requireStudentEnrollment(r.Context(), actor.ID, id)
	if err != nil {
		return err
	}
	questions, err := readQuestionSnapshot(a.QuestionSnapshot)
	if err != nil {
		return err
	}
	index, err := strconv.Atoi(chi.URLParam(r, "index"))
	if err != nil || index < 0 || index >= len(questions) {
		return errNotFound("配图不存在")
	}
	params, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return errBadRequest("数据校验失败")
	}
	for _, name := range []string{"partId", "optionKey"} {
		if values, ok := params[name]; ok && (len(values) != 1 || values[0] == "") {
			return errBadRequest("数据校验失败")
		}
	}
	key := questions[index].figureKey(params.Get("partId"), params.Get("optionKey"))
	if key == "" || s.store == nil {
		return errNotFound("配图不存在")
	}
	data, err := s.store.Get(r.Context(), key, storage.DefaultMaxBytes)
	if errors.Is(err, storage.ErrNotFound) {
		return errNotFound("配图不存在")
	}
	if err != nil {
		return err
	}
	mime, _, ok := detectCorrectionRasterMime(data)
	if !ok {
		return errNotFound("配图不存在")
	}
	return serveBinary(w, r, key, mime, "private, no-store", "", data)
}
