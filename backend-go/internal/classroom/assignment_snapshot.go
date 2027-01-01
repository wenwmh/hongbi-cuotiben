package classroom

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// Keep the database and student representations distinct. Neither carries
// arbitrary JSON from the question bank, even inside options or parts.
type snapshotOption struct {
	history.OptionText
	FigureImageURL *string `json:"figureImageUrl"`
}

type snapshotBody struct {
	history.SnapshotText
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
	history.OptionText
	history.FigureReview
	ContentLatex   string `json:"contentLatex"`
	FigureImageKey string `json:"figureImageKey"`
}

type sourcePart struct {
	history.SnapshotText
	history.FigureReview
	ID                string         `json:"id"`
	PartNo            string         `json:"partNo"`
	FigureImageKey    string         `json:"figureImageKey"`
	StructuredOptions []sourceOption `json:"structuredOptions"`
}

func projectBody(body history.SnapshotText, options []sourceOption, key string) history.StoredBody {
	if body.OptionsJSON == nil {
		body.OptionsJSON = []string{}
	}
	body.OptionLayout = firstNonEmpty(body.OptionLayout, "auto")
	body.FigureKind = firstNonEmpty(body.FigureKind, "none")
	out := history.StoredBody{SnapshotText: body, FigureKey: key, StructuredOptions: make([]history.StoredOption, 0, len(options))}
	for _, opt := range options {
		opt.Text = firstNonEmpty(opt.Text, opt.ContentLatex)
		opt.Label = firstNonEmpty(opt.Label, opt.Key)
		out.StructuredOptions = append(out.StructuredOptions, history.StoredOption{OptionText: opt.OptionText, FigureKey: opt.FigureImageKey, FigureReview: opt.FigureReview})
	}
	return out
}

func snapshotFigureKeys(questions []history.StoredQuestion) []string {
	var keys []string
	seen := make(map[string]bool)
	add := func(key string) {
		if key != "" && !seen[key] {
			seen[key] = true
			keys = append(keys, key)
		}
	}
	collect := func(body history.StoredBody) {
		add(body.FigureKey)
		for _, option := range body.StructuredOptions {
			add(option.FigureKey)
		}
	}
	for _, question := range questions {
		collect(question.StoredBody)
		for _, part := range question.Parts {
			collect(part.StoredBody)
		}
	}
	return keys
}

func buildQuestionSnapshot(ctx context.Context, q *sqlcgen.Queries, paperID, ownerID string) ([]byte, []string, error) {
	rows, err := q.ListSnapshotQuestions(ctx, sqlcgen.ListSnapshotQuestionsParams{PaperID: paperID, OwnerID: ownerID})
	if err != nil || len(rows) == 0 {
		return nil, nil, err
	}
	return freezeQuestions(rows)
}

func freezeQuestions(rows []sqlcgen.ListSnapshotQuestionsRow) ([]byte, []string, error) {
	out := make([]history.StoredQuestion, 0, len(rows))
	var problems []string
	for i, row := range rows {
		body := history.SnapshotText{No: row.No, StemLatex: row.StemLatex, OptionLayout: row.OptionLayout, FigureKind: row.FigureKind, FigureSVG: row.FigureSvg}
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
		question := history.StoredQuestion{PaperItemID: row.ID, Index: i, OrderIndex: row.OrderIndex, PoolStatus: row.PoolStatus,
			StoredBody: projectBody(body, opts, deref(row.FigureImageKey)), Parts: make([]history.StoredPart, 0, len(parts))}
		for _, part := range parts {
			part.No = firstNonEmpty(part.No, part.PartNo)
			partBody := projectBody(part.SnapshotText, part.StructuredOptions, part.FigureImageKey)
			partBody.FigureReview = part.FigureReview
			question.Parts = append(question.Parts, history.StoredPart{ID: part.ID, StoredBody: partBody})
		}
		problems = append(problems, question.PublicationProblems(exports.SanitizeSVG)...)
		out = append(out, question)
	}
	if len(problems) > 0 {
		return nil, nil, errConflict(strings.Join(problems, "；"))
	}
	raw, err := json.Marshal(out)
	return raw, snapshotFigureKeys(out), err
}

func readQuestionSnapshot(raw []byte) ([]history.StoredQuestion, error) {
	return readSnapshotMedia(raw, nil)
}

// Resolve provenance at most once per assignment, and only for old rows.
// The question content and image keys always come from the frozen snapshot.
func readSnapshotMedia(raw []byte, legacyAccess func() bool) ([]history.StoredQuestion, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var questions []history.StoredQuestion
	if err := json.Unmarshal(raw, &questions); err != nil {
		return nil, err
	}
	allowLegacy := false
	for i := range questions {
		if questions[i].PoolStatus == "" && legacyAccess != nil {
			allowLegacy = legacyAccess()
			legacyAccess = nil
		}
		if e := questions[i].EnforceVectorPolicy(exports.SanitizeSVG, allowLegacy); e != nil {
			return nil, errConflict(e.Error())
		}
	}
	return questions, nil
}

func (s *Service) legacyPaperReviewed(ctx context.Context, a sqlcgen.Assignment, batch sqlcgen.GetBatchByIDRow) bool {
	if batch.PaperID == nil || batch.ID != a.BatchID || batch.OwnerID != a.OwnerID || deref(batch.ClassID) != a.ClassID {
		return false
	}
	paper, err := s.q.GetPaperByID(ctx, *batch.PaperID)
	return err == nil && paper.OwnerID == a.OwnerID && paper.SourceKind == "library"
}

func studentView(body history.StoredBody, base, partID string) snapshotBody {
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
	out := snapshotBody{SnapshotText: body.SnapshotText, FigureImageURL: imageURL(body.FigureKey, ""),
		StructuredOptions: make([]snapshotOption, 0, len(body.StructuredOptions))}
	if out.OptionsJSON == nil {
		out.OptionsJSON = []string{}
	}
	for _, opt := range body.StructuredOptions {
		out.StructuredOptions = append(out.StructuredOptions, snapshotOption{opt.OptionText, imageURL(opt.FigureKey, opt.Key)})
	}
	return out
}

func snapshotFigureBase(assignmentID string, index int) string {
	return "/api/student/assignments/" + url.PathEscape(assignmentID) + "/snapshot-figures/" + strconv.Itoa(index)
}

func studentQuestionSnapshot(a sqlcgen.Assignment, legacyAccess func() bool) ([]snapshotQuestion, error) {
	questions, err := readSnapshotMedia(a.QuestionSnapshot, legacyAccess)
	if err != nil {
		return nil, err
	}
	out := make([]snapshotQuestion, 0, len(questions))
	for i, q := range questions {
		base := snapshotFigureBase(a.ID, i)
		view := snapshotQuestion{Index: i, OrderIndex: q.OrderIndex, snapshotBody: studentView(q.StoredBody, base, ""), Parts: make([]snapshotPart, 0, len(q.Parts))}
		for _, part := range q.Parts {
			view.Parts = append(view.Parts, snapshotPart{part.ID, studentView(part.StoredBody, base, part.ID)})
		}
		out = append(out, view)
	}
	return out, nil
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
	var legacySubmission string
	questions, err := readSnapshotMedia(a.QuestionSnapshot, func() bool {
		batch, err := s.q.GetBatchByID(r.Context(), a.BatchID)
		if err != nil {
			return false
		}
		if s.legacyPaperReviewed(r.Context(), a, batch) {
			return true
		}
		if !batch.Published || !batch.ShowAnswers {
			return false
		}
		_, live, submission, err := s.verifyStudentExportVisibility(r.Context(), actor.ID, id, "")
		if err != nil || !live.ShowAnswers {
			return false
		}
		legacySubmission = *submission.SubmissionID
		return true
	})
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
	key := questions[index].FigureStorageKey(params.Get("partId"), params.Get("optionKey"))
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
	if legacySubmission != "" {
		_, batch, _, err := s.verifyStudentExportVisibility(r.Context(), actor.ID, id, legacySubmission)
		if err != nil || !batch.ShowAnswers {
			return errNotFound("配图不存在")
		}
	}
	return serveBinary(w, r, key, mime, "private, no-store", "", data)
}
