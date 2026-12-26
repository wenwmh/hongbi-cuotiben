package exports

import (
	"context"
	"errors"
	"testing"
)

func TestVectorOnlyNoRasterFallback(t *testing.T) {
	key := "old.jpg"
	svg := `<svg viewBox="0 0 20 20"><circle cx="8" cy="8" r="4"/></svg>`
	for _, kind := range []string{"geometry", "function_plot", "number_line", "coordinate", "solid_geometry", "circuit", "chart", "statistical_chart"} {
		t.Run(kind, func(t *testing.T) {
			q := ExportQuestion{Key: "q", FigureMode: "image", FigureKind: kind, FigureImageKey: key}
			plan := func(tex bool) error {
				return NewAssetPlan().PlanDocumentAssets(context.Background(), nil, nil, &ExportDocument{Questions: []ExportQuestion{q}}, tex)
			}
			if !errors.Is(plan(false), ErrAssetMissing) {
				t.Fatal("legacy crop allowed")
			}
			q.FigureSVG = svg
			if err := plan(false); err != nil {
				t.Fatal(err)
			}
			if !errors.Is(plan(true), ErrAssetTranscodeFailed) {
				t.Fatal("print fallback allowed")
			}
			q.Kind = "choice"
			for _, k := range []string{"A", "B", "C"} {
				q.StructuredOptions = append(q.StructuredOptions, StructuredOption{Key: k, FigureSVG: &svg, FigureImageKey: &key})
			}
			q.StructuredOptions = append(q.StructuredOptions, StructuredOption{Key: "D", FigureImageKey: &key})
			pf := InspectPaperPreflight(context.Background(), nil, "", "", []ExportQuestion{q}, nil)
			if pf.HasRasterFigures || pf.MissingCount == 0 || !errors.Is(plan(false), ErrAssetMissing) {
				t.Fatal("missing D bypassed policy")
			}
		})
	}
}
