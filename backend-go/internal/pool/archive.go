package pool

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"path"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	archiveVersion      = 1
	archiveMaxQuestions = 200
	archiveMaxFiles     = 2048
	archiveMaxBytes     = 32 << 20
	manifestMaxBytes    = 8 << 20
)

type archiveManifest struct {
	Version   int               `json:"version"`
	Questions []archiveQuestion `json:"questions"`
}

// Only portable content crosses tenants. Media fields point at archive members,
// never at application storage paths. Revision IDs are informational.
type archiveQuestion struct {
	Revision          int64              `json:"revision"`
	UpdatedAt         string             `json:"updatedAt"`
	PoolStatus        string             `json:"poolStatus"`
	Subject           string             `json:"subject"`
	Kind              string             `json:"kind"`
	DefaultMaxScore   float64            `json:"defaultMaxScore"`
	StemLatex         string             `json:"stemLatex"`
	OptionsJSON       []string           `json:"optionsJson"`
	StructuredOptions []StructuredOption `json:"structuredOptions"`
	OptionLayout      string             `json:"optionLayout"`
	Parts             []QuestionPart     `json:"parts"`
	AnswerLatex       string             `json:"answerLatex"`
	AnalysisLatex     string             `json:"analysisLatex"`
	AnswerSource      string             `json:"answerSource"`
	FigureKind        string             `json:"figureKind"`
	FigureSvg         *string            `json:"figureSvg"`
	FigureCaption     *string            `json:"figureCaption"`
	FigureImageKey    *string            `json:"figureImageKey"`
	FigureMode        string             `json:"figureMode"`
	KnowledgePoints   []string           `json:"knowledgePoints"`
	Rubric            []RubricItem       `json:"rubric"`
	Difficulty        *string            `json:"difficulty,omitempty"`
	AssessmentSource  *string            `json:"assessmentSource,omitempty"`
}

type archivePanel struct {
	svg, key   **string
	vectorOnly bool
}

func (q *archiveQuestion) panels() []archivePanel {
	var panels []archivePanel
	add := func(svg, key **string, opts []StructuredOption, vectorOnly bool) {
		panels = append(panels, archivePanel{svg, key, vectorOnly})
		for i := range opts {
			panels = append(panels, archivePanel{&opts[i].FigureSvg, &opts[i].FigureImageKey, vectorOnly})
		}
	}
	math := figurepolicy.VectorOnly(q.FigureKind)
	add(&q.FigureSvg, &q.FigureImageKey, q.StructuredOptions, math)
	for i := range q.Parts {
		p := &q.Parts[i]
		add(&p.FigureSvg, &p.FigureImageKey, p.StructuredOptions, math || figurepolicy.VectorOnly(p.FigureKind))
	}
	return panels
}

type archiveFiles map[string][]byte

func readArchive(w http.ResponseWriter, r *http.Request) (archiveManifest, archiveFiles, error) {
	var manifest archiveManifest
	invalid := errBad("题库包格式错误或超过大小限制")
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, uploadBodyLimit))
	if err != nil {
		return manifest, nil, invalid
	}
	reader, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil || len(reader.File) > archiveMaxFiles {
		return manifest, nil, invalid
	}
	files := archiveFiles{}
	remaining := archiveMaxBytes
	for _, entry := range reader.File {
		name := entry.Name
		limit := poolFigureMaxBytes
		if name == "manifest.json" {
			limit = manifestMaxBytes
		} else if path.Dir(name) != "assets" || storage.ValidateKey(name) != nil {
			return manifest, nil, invalid
		}
		if _, exists := files[name]; exists || !entry.Mode().IsRegular() || entry.UncompressedSize64 > uint64(min(limit, remaining)) {
			return manifest, nil, invalid
		}
		src, err := entry.Open()
		if err != nil {
			return manifest, nil, invalid
		}
		data, err := io.ReadAll(io.LimitReader(src, int64(min(limit, remaining))+1))
		src.Close()
		if err != nil || len(data) > min(limit, remaining) {
			return manifest, nil, invalid
		}
		remaining -= len(data)
		files[name] = data
	}
	if err := parseStrictJSONObject(files["manifest.json"], &manifest); err != nil || manifest.Version != archiveVersion ||
		len(manifest.Questions) == 0 || len(manifest.Questions) > archiveMaxQuestions {
		return manifest, nil, invalid
	}
	delete(files, "manifest.json")
	return manifest, files, nil
}

func (f archiveFiles) write(w http.ResponseWriter, manifest archiveManifest) error {
	body, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	if len(body) > manifestMaxBytes || len(f) >= archiveMaxFiles {
		return errBad("题库包过大，请分批导出")
	}
	f["manifest.json"] = body
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	remaining := archiveMaxBytes
	for name, data := range f {
		remaining -= len(data)
		if remaining < 0 {
			return errBad("题库包过大，请分批导出")
		}
		entry, err := zw.Create(name)
		if err != nil {
			return err
		}
		if _, err = entry.Write(data); err != nil {
			return err
		}
	}
	if err := zw.Close(); err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="questions.zip"`)
	_, err = w.Write(buf.Bytes())
	return err
}

func archiveBitmapExtension(raw []byte) string {
	switch http.DetectContentType(raw) {
	case "image/jpeg":
		return "jpg"
	case "image/png":
		return "png"
	case "image/webp":
		return "webp"
	}
	return ""
}

func validArchiveSVG(name string, files archiveFiles) *string {
	if !strings.HasSuffix(name, ".svg") {
		return nil
	}
	raw := string(files[name])
	return archiveSVG(raw)
}

func archiveSVG(raw string) *string {
	clean := exports.SanitizeSVG(raw)
	if clean == "" || len(clean) > 100000 {
		return nil
	}
	return &clean
}
