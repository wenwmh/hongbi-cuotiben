package exports

import (
	"context"
	"errors"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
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

func TestPreflightTikZRequiresSanitizedBlockAndWebSVG(t *testing.T) {
	valid := `\begin{tikzpicture}\draw (0,0) -- (1,1);\end{tikzpicture}`
	invalid := valid + valid
	svg := `<svg><circle r="2"/></svg>`
	for _, tc := range []struct {
		name  string
		q     ExportQuestion
		count int
		texOK bool
	}{
		{"adjacent blocks", ExportQuestion{FigureTikZ: invalid}, 0, false},
		{"unsafe part", ExportQuestion{FigureSVG: svg, FigureTikZ: valid, Parts: []QuestionPart{{FigureTikZ: &invalid}}}, 1, false},
		{"unsafe option", ExportQuestion{FigureSVG: svg, FigureTikZ: valid, StructuredOptions: []StructuredOption{{Key: "A", FigureTikZ: &invalid}}}, 1, false},
		{"missing nested option", ExportQuestion{FigureSVG: svg, FigureTikZ: valid, Parts: []QuestionPart{{StructuredOptions: []StructuredOption{{Key: "D"}}}}}, 1, false},
		{"TikZ only", ExportQuestion{FigureTikZ: valid}, 1, true},
		{"stripped raster with TikZ", ExportQuestion{FigureSVG: `<svg><image href="old.jpg"/></svg>`, FigureTikZ: valid}, 1, true},
		{"part TikZ only", ExportQuestion{FigureSVG: svg, FigureTikZ: valid, Parts: []QuestionPart{{FigureTikZ: &valid}}}, 2, true},
		{"option TikZ only", ExportQuestion{FigureSVG: svg, FigureTikZ: valid, StructuredOptions: []StructuredOption{{Key: "A", FigureTikZ: &valid}}}, 2, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := tc.q
			q.Key, q.FigureKind = "q", "geometry"
			doc := &ExportDocument{Questions: []ExportQuestion{q}}
			pf := InspectPaperPreflight(context.Background(), nil, "", "", doc.Questions, nil)
			if pf.MissingCount != 1 || pf.VectorFigureCount != tc.count {
				t.Fatalf("preflight: %+v", pf)
			}
			for _, tex := range []bool{false, true} {
				err := NewAssetPlan().PlanDocumentAssets(context.Background(), nil, nil, doc, tex)
				if tex && tc.texOK {
					if err != nil {
						t.Fatal(err)
					}
				} else if !errors.Is(err, ErrAssetMissing) {
					t.Fatalf("tex=%t expected missing figure, got %v", tex, err)
				}
			}
		})
	}
}

func TestLegacyWordBitmapRequiresReview(t *testing.T) {
	key := "papers/p/figures/docx-img_1-old.png"
	opt := StructuredOption{Key: "B", FigureImageKey: &key}
	for _, q := range []ExportQuestion{
		{FigureKind: "illustration", FigureImageKey: key},
		{FigureKind: "none", StructuredOptions: []StructuredOption{opt}},
		{Parts: []QuestionPart{{PartNo: "(1)", StructuredOptions: []StructuredOption{opt}}}},
		{FigureKind: "illustration", FigureImageKey: "private/other", FigurePending: true},
	} {
		if q.AssemblyVectorProblem() == "" || q.vectorProblem() == "" {
			t.Fatalf("unreviewed image allowed: %+v", q)
		}
	}
}

func TestBitmapPoolStatusOnAssemblyAndExport(t *testing.T) {
	key := "papers/p/figures/word-img_1-new.png"
	opt := StructuredOption{Key: "A", FigureImageKey: &key}
	for _, q := range []ExportQuestion{
		{FigureKind: "illustration", FigureImageKey: key},
		{StructuredOptions: []StructuredOption{opt}},
		{Parts: []QuestionPart{{FigureImageKey: &key}}},
		{Parts: []QuestionPart{{StructuredOptions: []StructuredOption{opt}}}},
	} {
		q.ApplyPoolStatus("verified")
		if q.FigurePending || q.AssemblyVectorProblem() != "" || q.vectorProblem() != "" {
			t.Fatalf("verified illustration blocked: %+v", q)
		}
		q.ApplyPoolStatus("candidate")
		if !q.FigurePending || q.AssemblyVectorProblem() == "" || q.vectorProblem() == "" {
			t.Fatalf("candidate bitmap allowed: %+v", q)
		}
	}
	pool := &sqlcgen.ListQuestionsByIDsRow{PoolStatus: "candidate", StemLatex: "文字"}
	merge := func() ExportQuestion {
		return buildQuestionFromSources("q", "1", 0, nil, pool, "", "", "", "", "", nil, 5, false, false, false)
	}
	if q := merge(); q.FigurePending || q.AssemblyVectorProblem() != "" {
		t.Fatal("pure text candidate blocked")
	}
	pool.FigureImageKey = &key
	if q := merge(); !q.FigurePending || q.vectorProblem() == "" {
		t.Fatal("unreviewed mistake bitmap exported")
	}
}

func TestAssemblyVectorProblem(t *testing.T) {
	key := "old.jpg"
	svg := `<svg><circle r="2"/></svg>`
	evidence := StructuredOption{Key: "A", FigureImageKey: &key, FigureSVG: &svg}
	for _, q := range []ExportQuestion{
		{FigureKind: "geometry", FigureSVG: svg, FigureImageKey: key},
		{FigureKind: "geometry", FigureSVG: svg, StructuredOptions: []StructuredOption{evidence}},
		{FigureKind: "geometry", OptionLayout: "in_stem_figure", FigureSVG: svg, StructuredOptions: []StructuredOption{evidence}},
		{FigureKind: "geometry", FigureSVG: svg, Parts: []QuestionPart{{FigureImageKey: &key, FigureSVG: &svg}}},
		{FigureKind: "geometry", FigureSVG: svg, Parts: []QuestionPart{{FigureKind: "geometry", FigureSVG: &svg, StructuredOptions: []StructuredOption{evidence}}}},
		{FigureKind: "illustration", Parts: []QuestionPart{{FigureKind: "geometry", FigureSVG: &svg, StructuredOptions: []StructuredOption{evidence}}}},
	} {
		q.ApplyPoolStatus("verified")
		if q.AssemblyVectorProblem() == "" {
			t.Errorf("assembly retained a math crop alongside an SVG: %+v", q)
		}
		if problem := q.vectorProblem(); problem != "" {
			t.Errorf("SVG export blocked: %s", problem)
		}
	}
	stale := StructuredOption{Key: "A", FigureImageKey: &key}
	for name, q := range map[string]ExportQuestion{
		"cleared stem":    {FigureKind: "geometry", StructuredOptions: []StructuredOption{{Key: "A", ContentLatex: "1"}}},
		"stripped raster": {FigureKind: "geometry", FigureSVG: `<svg><image href="old.jpg"/></svg>`},
		"stale stem":      {FigureKind: "geometry", FigureImageKey: key},
		"stale option":    {FigureKind: "geometry", FigureSVG: svg, StructuredOptions: []StructuredOption{stale}},
		"hidden option":   {FigureKind: "geometry", OptionLayout: "in_stem_figure", StructuredOptions: []StructuredOption{stale}},
		"missing option":  {FigureKind: "geometry", FigureSVG: svg, StructuredOptions: []StructuredOption{{Key: "A", FigureSVG: &svg}, {Key: "B"}}},
		"missing part":    {FigureKind: "illustration", Parts: []QuestionPart{{FigureKind: "geometry"}}},
		"stale part":      {FigureKind: "geometry", FigureSVG: svg, Parts: []QuestionPart{{FigureImageKey: &key}}},
		"nested option":   {FigureKind: "none", Parts: []QuestionPart{{FigureKind: "geometry", FigureSVG: &svg, StructuredOptions: []StructuredOption{stale}}}},
	} {
		if q.AssemblyVectorProblem() == "" {
			t.Errorf("allowed %s", name)
		}
	}
	for _, good := range []ExportQuestion{
		{FigureKind: "geometry", StructuredOptions: []StructuredOption{{Key: "A", FigureSVG: &svg}, {Key: "B", FigureSVG: &svg}}},
		{FigureKind: "illustration", Parts: []QuestionPart{{FigureKind: "geometry", FigureSVG: &svg, StructuredOptions: []StructuredOption{{Key: "A", FigureSVG: &svg}}}}},
	} {
		if problem := good.AssemblyVectorProblem(); problem != "" {
			t.Fatal(problem)
		}
	}
}
