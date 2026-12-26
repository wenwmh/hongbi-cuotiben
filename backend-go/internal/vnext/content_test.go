package vnext_test

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

func question(t *testing.T, d database, mode string) {
	t.Helper()
	d.exec(t, "INSERT INTO questions(tenant_id,question_id,owner_id,subject) VALUES ('t','q','owner','math')")
	d.exec(t, `INSERT INTO question_revisions(tenant_id,revision_id,question_id,subject,revision_no,editor_id,
        question_type,stem_latex,option_media_mode,answer_latex,answer_source)
        VALUES ('t','r','q','math',1,'owner','choice','original',$1,'A','teacher')`, mode)
	d.exec(t, "INSERT INTO question_tags VALUES ('t','r','n','math','knowledge_point',true,ARRAY['n'])")
}

func TestFigureOwnership(t *testing.T) {
	d := setup(t)
	question(t, d, "per_option_figures")
	ctx := t.Context()
	d.exec(t, `
        INSERT INTO document_pages(tenant_id,page_id,file_id,file_page,original_sha256,page_sha256,
            algorithm_version,width_px,height_px,logical_order)
        SELECT 't','p'||i,'file',i,sha256('file'),sha256(i::text::bytea),'v1',800,600,i FROM generate_series(1,2) i;
        INSERT INTO question_options(tenant_id,revision_id,option_key,content_latex)
        SELECT 't','r',k,'' FROM unnest(ARRAY['A','B','C','D']) k;
        INSERT INTO evidence_units SELECT 't','r','e'||i,'p1','strip',i,ARRAY[i,0,i+1,5]
            FROM generate_series(1,4) i;
        INSERT INTO evidence_units VALUES ('t','r','main','p1','stem',0,ARRAY[1,6,5,10]),
            ('t','r','extra','p1','extra',0,ARRAY[1,12,5,16]);
        INSERT INTO illustration_assets VALUES ('t','clean',sha256('clean'),'owner');
    `)
	d.rejects(t, "23P01", "INSERT INTO evidence_units VALUES ('t','r','strip','p1','strip',0,ARRAY[1,0,5,5])")
	raster := `INSERT INTO question_figures(tenant_id,revision_id,figure_id,scope,figure_kind,carrier,
        raster_asset_key,evidence_unit_id,svg_content)
        VALUES ('t','r','stem','stem',$1,'raster','clean','main',$2)`
	for _, kind := range []string{"geometry", "function_plot", "number_line", "coordinate", "solid_geometry", "circuit", "statistical_chart"} {
		d.rejects(t, "23514", raster, kind, nil)
	}
	d.rejects(t, "23514", raster, "illustration", "<svg/>")
	d.exec(t, raster, "illustration", nil)
	d.rejects(t, "23514", "INSERT INTO published_questions(tenant_id,question_id,revision_id) VALUES ('t','q','r')")
	svg, source := "<svg/>", "line(0,0,1,1)"
	panel := sqlcgen.AddQuestionFigureParams{
		TenantID: "t", RevisionID: "r", Scope: "option", PanelIndex: 1, FigureKind: "geometry",
		Carrier: "svg", SvgContent: &svg, PythonSource: &source, Provenance: []byte("{}"),
	}
	panel.FigureID = "bad"
	panel.EvidenceUnitID = "extra"
	requireCode(t, d.q.AddQuestionFigure(ctx, panel), "23514")
	for i, key := range []string{"A", "B", "C", "D"} {
		panel.FigureID = key
		panel.OptionKey = &key
		panel.EvidenceUnitID = []string{"e1", "e2", "e3", "e4"}[i]
		must(t, d.q.AddQuestionFigure(ctx, panel))
	}
	panel.FigureID = "other"
	panel.PanelIndex = 2
	panel.EvidenceUnitID = "main"
	requireCode(t, d.q.AddQuestionFigure(ctx, panel), "23505")
	panel.EvidenceUnitID = "extra"
	panel.PanelIndex = 1
	requireCode(t, d.q.AddQuestionFigure(ctx, panel), "23505")
	must(t, d.q.PublishQuestion(ctx, sqlcgen.PublishQuestionParams{TenantID: "t", QuestionID: "q", RevisionID: "r"}))
	figures, err := d.q.ListQuestionFigures(ctx, sqlcgen.ListQuestionFiguresParams{TenantID: "t", RevisionID: "r"})
	must(t, err)
	if len(figures) != 5 || figures[0].SvgContent != nil || *figures[0].RasterAssetKey != "clean" {
		t.Fatalf("wrong figure manifest: %+v", figures)
	}
	for i, k := range []string{"A", "B", "C", "D"} {
		f := figures[i+1]
		if *f.OptionKey != k || *f.PythonSource != source {
			t.Fatal(f)
		}
	}
	panel.PanelIndex = 2
	requireCode(t, d.q.AddQuestionFigure(ctx, panel), "23514")
	d.rejects(t, "23514", "UPDATE question_figures SET panel_index=9")
}

func TestEvidenceBounds(t *testing.T) {
	d := setup(t)
	question(t, d, "text_only")
	d.exec(t, `INSERT INTO document_pages(tenant_id,page_id,file_id,file_page,original_sha256,page_sha256,
        algorithm_version,width_px,height_px,logical_order)
        VALUES ('t','p','file',1,sha256('file'),sha256('page'),'v1',800,600,1)`)
	for _, bounds := range []string{"{0,NULL,4,5}", "{3,0,3,4}", "{0,3,4,2}", "[0:3]={0,1,2,3}", "{{0},{1},{2},{3}}"} {
		d.rejects(t, "23514", `INSERT INTO evidence_units VALUES ('t','r','e','p','region',0,$1::text::integer[])`, bounds)
	}
}

func TestMultiPagePanels(t *testing.T) {
	d := setup(t)
	question(t, d, "shared_stem_diagram")
	d.exec(t, `
        INSERT INTO document_pages(tenant_id,page_id,file_id,file_page,original_sha256,page_sha256,
            algorithm_version,width_px,height_px,logical_order)
        SELECT 't','p'||i,'pdf',i,sha256('pdf'),sha256(i::text::bytea),'v1',800,600,i FROM generate_series(1,2) i;
        INSERT INTO evidence_units SELECT 't','r','e'||i,CASE WHEN i=1 THEN 'p1' ELSE 'p2' END,
            'region'||i,0,ARRAY[i,0,i+1,5] FROM generate_series(1,4) i;
        INSERT INTO question_parts(tenant_id,revision_id,part_id,position,stem_latex,option_media_mode)
        VALUES ('t','r','part',1,'part','shared_stem_diagram');
        INSERT INTO question_figures(tenant_id,revision_id,figure_id,scope,panel_index,panel_label,
            figure_kind,carrier,svg_content,evidence_unit_id)
        SELECT 't','r','f'||i,'stem',i,label,'geometry','svg','<svg/>','e'||i
            FROM unnest(ARRAY['图1','图2','备用图']) WITH ORDINALITY AS panels(label,i);
    `)
	d.rejects(t, "23505", `INSERT INTO question_figures(tenant_id,revision_id,figure_id,scope,part_id,panel_label,
        figure_kind,carrier,svg_content,evidence_unit_id)
        VALUES ('t','r','other','part','part','图(1)','geometry','svg','<svg/>','e4')`)
	d.exec(t, "INSERT INTO published_questions(tenant_id,question_id,revision_id) VALUES ('t','q','r')")
	d.count(t, "SELECT count(DISTINCT page_id) FROM question_figures JOIN evidence_units USING(tenant_id,revision_id,evidence_unit_id)", 2)
	d.count(t, "SELECT count(*) FROM question_figures WHERE panel_label IN ('图1','图2','备用图')", 3)
}

func paper(t *testing.T, d database) {
	t.Helper()
	question(t, d, "text_only")
	d.exec(t, `
        INSERT INTO published_questions(tenant_id,question_id,revision_id) VALUES ('t','q','r');
        UPDATE questions SET current_revision_id='r';
        INSERT INTO papers(tenant_id,paper_id,owner_id) VALUES ('t','p','owner');
        INSERT INTO paper_revisions(tenant_id,paper_revision_id,paper_id,revision_no,title) VALUES ('t','v','p',1,'paper');
        INSERT INTO paper_items VALUES ('t','v','a',1,'I','1.','r',50,'printed'),
            ('t','v','b',2,'II','1.','r',125,'official'),('t','v','c',3,'II','','r',NULL,'unknown');
        INSERT INTO published_papers VALUES ('t','p','v');
        UPDATE papers SET current_revision_id='v';
    `)
}

func TestPaperSlotsAndFrozenQuestion(t *testing.T) {
	d := setup(t)
	paper(t, d)
	d.exec(t, `
        INSERT INTO question_revisions(tenant_id,revision_id,question_id,subject,revision_no,editor_id,question_type,stem_latex,answer_source)
        VALUES ('t','r2','q','math',2,'owner','choice','changed','teacher');
        INSERT INTO question_tags VALUES ('t','r2','n','math','knowledge_point',true,ARRAY['n']);
    `)
	d.rejects(t, "23505", "INSERT INTO question_tags VALUES ('t','r2','m','math','knowledge_point',true,ARRAY['m'])")
	d.exec(t, "INSERT INTO published_questions(tenant_id,question_id,revision_id) VALUES ('t','q','r2')")
	next, prev := "r2", "r"
	for _, want := range []int64{1, 0} {
		n, err := d.q.AdvanceQuestion(t.Context(), sqlcgen.AdvanceQuestionParams{
			TenantID: "t", QuestionID: "q", CurrentRevisionID: &next, PreviousRevisionID: &prev,
		})
		must(t, err)
		if n != want {
			t.Fatalf("revision CAS affected %d rows", n)
		}
	}
	items, err := d.q.ListPaperItems(t.Context(), sqlcgen.ListPaperItemsParams{TenantID: "t", PaperRevisionID: "v"})
	must(t, err)
	if len(items) != 3 || items[0].DisplayNo != "1." || items[1].DisplayNo != "1." ||
		items[2].DisplayNo != "" || *items[1].MaxUnits != 125 {
		t.Fatal(items)
	}
	d.count(t, "SELECT count(*) FROM paper_items JOIN question_revisions USING(tenant_id,revision_id) WHERE stem_latex='original'", 3)
	d.rejects(t, "23514", "UPDATE question_revisions SET stem_latex='rewrite'")
	d.rejects(t, "23514", "INSERT INTO paper_items VALUES ('t','v','late',4,'','','r',NULL,'unknown')")
	d.exec(t, `
        INSERT INTO assessments(tenant_id,assessment_id,owner_id,authorization_scope_id,scope_kind,class_id,term_id,
            category,delivery_mode,binding_mode,paper_revision_id,scoring_mode)
        VALUES ('t','a','owner','c','class','c','term','homework','online_submit','bound_paper','v','points');
        INSERT INTO assessment_items(tenant_id,assessment_id,assessment_item_id,order_index,binding_mode,paper_revision_id,paper_item_id,revision_id)
        VALUES ('t','a','slot',1,'bound_paper','v','a','r');
    `)
	d.rejects(t, "23503", `INSERT INTO assessment_items(tenant_id,assessment_id,assessment_item_id,order_index,
        binding_mode,paper_revision_id,paper_item_id,revision_id) VALUES ('t','a','slot2',2,'bound_paper','v','b','r2')`)
	d.rejects(t, "23503", "DELETE FROM questions")
	d.rejects(t, "23514", "DELETE FROM question_revisions WHERE revision_id='r'")
	d.rejects(t, "23503", "DELETE FROM papers")
	d.rejects(t, "23503", "DELETE FROM classes")
	d.rejects(t, "23503", "DELETE FROM academic_terms")
	d.rejects(t, "23503", "DELETE FROM users WHERE user_id='owner'")
	d.count(t, "SELECT count(*) FROM paper_items", 3)
}

func TestSupersedeFigureCards(t *testing.T) {
	d := setup(t)
	question(t, d, "text_only")
	ctx := t.Context()
	d.exec(t, `
        INSERT INTO document_pages(tenant_id,page_id,file_id,file_page,original_sha256,page_sha256,
            algorithm_version,width_px,height_px,logical_order)
        VALUES ('t','p','file',1,sha256('file'),sha256('page'),'v1',800,600,1);
        INSERT INTO evidence_units VALUES ('t','r','e','p','region',0,ARRAY[0,0,100,100]);
        INSERT INTO question_figures(tenant_id,revision_id,figure_id,scope,figure_kind,carrier,evidence_unit_id)
        VALUES ('t','r','f','stem','geometry','pending','e');
    `)
	revision, figure := "r", "f"
	card := sqlcgen.CreateCardParams{TenantID: "t", CardID: "original", Domain: "extract_figure",
		RevisionID: &revision, FigureID: &figure, RunID: "run1", ExpectedVersion: 1, DedupKey: "redraw"}
	must(t, d.q.CreateCard(ctx, card))
	request, teacher, choice := "defer-request", "owner", "defer"
	n, err := d.q.ResolveCard(ctx, sqlcgen.ResolveCardParams{TenantID: "t", CardID: "original",
		RunID: "run1", ExpectedVersion: 1, RequestID: &request, DecidedBy: &teacher, Choice: &choice})
	must(t, err)
	if n != 1 {
		t.Fatal("figure card was not deferred")
	}
	card.CardID, card.RunID = "replacement", "run2"
	requireCode(t, d.q.CreateCard(ctx, card), "23505")

	otherRevision := "other"
	for _, tc := range []struct {
		revision *string
		run      string
		want     int64
	}{
		{&otherRevision, "run1", 0},
		{&revision, "other", 0},
		{&revision, "run1", 1},
		{&revision, "run1", 0},
	} {
		n, err := d.q.SupersedeFigureCards(ctx, sqlcgen.SupersedeFigureCardsParams{
			TenantID: "t", RevisionID: tc.revision, RunID: tc.run})
		must(t, err)
		if n != tc.want {
			t.Fatalf("superseded %d cards, want %d", n, tc.want)
		}
	}
	must(t, d.q.CreateCard(ctx, card))
	d.count(t, `SELECT count(*) FROM decision_cards WHERE card_id='original' AND state='superseded'
        AND option_key='defer' AND request_id='defer-request' AND decided_by='owner'`, 1)
	d.count(t, "SELECT count(*) FROM decision_cards WHERE dedup_key='redraw' AND state='pending'", 1)
}
