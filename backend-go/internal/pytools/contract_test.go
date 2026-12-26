package pytools

import (
	"context"
	"encoding/json"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Derive the contract from the actual FastAPI routes, including nullable types.
// No checked-in schema copy can silently drift away from Pydantic.
func TestPyToolsContractParity(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "uv", "run", "--frozen", "python", "-c", `
import json
from app import app
api = app.openapi()
schemas = api['components']['schemas']
models = {'AnswerSliceRegion': 'AnswerSliceRegion'}
for path in ('/v2/image/crop-slice','/v2/pdf/info-file','/v2/pdf/render-to-dir','/v2/diagram/render-code','/v2/pdf/render-svg'):
    body = api['paths'][path]['post']['requestBody']['content']['application/json']['schema']
    models[path] = body['$ref'].split('/')[-1]
out = {}
for path, name in models.items():
    out[path] = {}
    for field, spec in schemas[name]['properties'].items():
        t = spec.get('anyOf', [spec])[0]
        out[path][field] = {k: t[k] for k in ('enum','minimum','maximum','minItems','maxItems','minLength','maxLength') if k in t}
        if spec.get('default') is not None:
            out[path][field]['default'] = spec['default']
print(json.dumps(out))
`)
	cmd.Dir = "../../../services/py-tools"
	raw, err := cmd.Output()
	if err != nil {
		t.Fatalf("FastAPI OpenAPI: %v", err)
	}
	type fields map[string]any
	var got map[string]fields
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	key := fields{"minLength": 1, "maxLength": 512}
	bbox := fields{"minItems": 4, "maxItems": 4}
	mime := fields{"enum": []string{"application/pdf", "image/png", "image/jpeg", "image/webp", "image/heic"}}
	page := fields{"minimum": 1, "maximum": 200}
	cases := []struct {
		path    string
		request any
		want    fields
	}{
		{"/v2/pdf/info-file", PDFInfoFileRequest{}, fields{"source_key": key, "mime": mime}},
		{"/v2/pdf/render-to-dir", PDFRenderToDirRequest{}, fields{"source_key": key, "mime": mime, "output_dir": key, "output_rel_dir": key, "start_page": page, "end_page": page}},
		{"AnswerSliceRegion", AnswerSliceRegion{}, fields{"source_key": key, "source_root": fields{"enum": sourceRoots}, "bbox": bbox, "kind": fields{"enum": regionKinds, "default": "work"}}},
		{"/v2/image/crop-slice", CropSliceRequest{}, fields{
			"operation": fields{"enum": cropOperations, "default": FigureCrop}, "mode": fields{"enum": cropModes, "default": CropStem},
			"source_key": key, "output_rel_key": key, "source_root": fields{"enum": sourceRoots, "default": "data"}, "bbox": bbox,
			"min_pad_px": fields{"minimum": 0, "maximum": 200}, "padding_ratio": fields{"minimum": 0, "maximum": 0.25},
			"clean_background": fields{"default": true}, "strip_stray_edges": fields{"default": true},
			"max_edge": fields{"minimum": 64, "maximum": 4096}, "max_width": fields{"minimum": 64, "maximum": 4096, "default": 1400},
			"regions": fields{"maxItems": MaxSliceRegions}, "max_regions": fields{"minimum": 1, "maximum": MaxSliceRegions, "default": DefaultSliceRegions},
			"scale":    fields{"minimum": MinZoom, "maximum": MaxZoom, "default": DefaultZoom},
			"svg_text": fields{"maxLength": 512000}, "quality": fields{"minimum": 40, "maximum": 100}, "output_format": fields{"enum": outputFormats},
		}},
		{"/v2/diagram/render-code", DiagramRenderCodeRequest{}, fields{
			"code":            fields{"minLength": 1, "maxLength": MaxDiagramCodeBytes},
			"render_png":      fields{"default": true},
			"zoom":            fields{"minimum": MinDiagramZoom, "maximum": MaxDiagramZoom, "default": DefaultDiagramZoom},
			"output_rel_key":  key,
			"expected_labels": fields{"maxItems": MaxDiagramLabels},
			"expected_panels": fields{"maxItems": MaxDiagramPanels},
			"timeout_sec":     fields{"minimum": MinDiagramTimeoutSec, "maximum": MaxDiagramTimeoutSec, "default": DefaultDiagramTimeout},
		}},
		{"/v2/pdf/render-svg", PDFRenderSVGRequest{}, fields{
			"svg":            fields{"minLength": 1, "maxLength": MaxDiagramSVGBytes},
			"title":          fields{"maxLength": MaxDiagramPDFTitleLen, "default": ""},
			"output_rel_key": key,
		}},
	}
	for _, tc := range cases {
		typ := reflect.TypeOf(tc.request)
		for i := 0; i < typ.NumField(); i++ {
			key := strings.Split(typ.Field(i).Tag.Get("json"), ",")[0]
			if _, ok := tc.want[key]; !ok {
				t.Errorf("unexpected Go field %s.%s", typ, key)
			}
		}
		if typ.NumField() != len(tc.want) {
			t.Errorf("%s field count drift", typ)
		}
		actual, _ := json.Marshal(got[tc.path])
		expected, _ := json.Marshal(tc.want)
		if string(actual) != string(expected) {
			t.Errorf("%s OpenAPI %s; Go %s", tc.path, actual, expected)
		}
	}
}

func TestCropErrorsRemainDistinct(t *testing.T) {
	for _, tc := range []struct {
		status int
		want   string
	}{
		{422, "参数"}, {404, "缺失"}, {429, "繁忙"}, {503, "繁忙"},
	} {
		if message := CropErrorMessage(&APIError{Status: tc.status}); !strings.Contains(message, tc.want) {
			t.Errorf("HTTP %d: %s", tc.status, message)
		}
	}
}
