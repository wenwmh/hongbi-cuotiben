package extract

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

func TestDocxEditionRejectsLegacyBitmapKeys(t *testing.T) {
	key := "papers/p/figures/docx-img_1-old.png"
	empty := []byte("[]")
	for _, q := range []sqlcgen.LockQuestionsByIDsRow{
		{FigureImageKey: &key, StructuredOptions: empty, Parts: empty},
		{StructuredOptions: []byte(`[{"figureImageKey":"papers/p/figures/docx-old.png"}]`), Parts: empty},
		{StructuredOptions: empty, Parts: []byte(`[{"figureImageKey":"mistakes/cropped/old.png"}]`)},
		{StructuredOptions: empty, Parts: []byte(`[{"structuredOptions":[{"figureImageKey":"papers/p/figures/docx-old.png"}]}]`)},
	} {
		if !unreviewedDocxEdition(q) {
			t.Errorf("unsafe candidate retained: %+v", q)
		}
	}
	key = "papers/p/figures/word-img_1.png"
	if unreviewedDocxEdition(sqlcgen.LockQuestionsByIDsRow{FigureImageKey: &key, StructuredOptions: empty, Parts: empty}) {
		t.Fatal("blocked new reviewable image")
	}
}

func TestDocxVisionRequest(t *testing.T) {
	data := base64.StdEncoding.EncodeToString(makeSmallPNG(t, 30, 20))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
		}
		for _, want := range []string{"data:image/png;base64," + data, "[IMG:img_1]", "figureSpoiler", "figureNeedsReview"} {
			if !strings.Contains(string(body), want) {
				t.Errorf("missing visual input: %s", want)
			}
		}
		args := `{"questions":[{"no":"1","stemLatex":"观察照片","figureImageId":"img_1","figureKind":"illustration","figureSpoiler":false,"figureNeedsReview":false}]}`
		quoted, _ := json.Marshal(args)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", quoted)
	}))
	defer srv.Close()
	gateway := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gateway.HTTPClientOverride = srv.Client()
	cfg := agent.ModelConfig{API: providers.APIOpenAICompletions, BaseURL: srv.URL, Model: "gpt-4o"}
	images := map[string]DocxExtractedImage{"img_1": {ID: "img_1", Data: data, Mime: "image/png"}}
	qs, err := ExtractPaperFromDocxText(context.Background(), agent.NewReActEngine(gateway), cfg, "1. 观察照片 [IMG:img_1]", "", images, "", nil)
	key := "photo.png"
	if err != nil || len(qs) != 1 || !qs[0].cleanIllustration || docxPoolStatus(qs[0], &key) != "candidate" {
		t.Fatalf("clean illustration should await teacher confirmation: %+v %v", qs, err)
	}
}

func TestDocxImageBudget(t *testing.T) {
	images := map[string]DocxExtractedImage{}
	var text strings.Builder
	for i := 0; i < 10; i++ {
		id := fmt.Sprintf("img_%d", i)
		images[id] = DocxExtractedImage{ID: id, Data: "YWJj", Mime: "image/png"}
		fmt.Fprintf(&text, "[IMG:%s][IMG:%s]", id, id)
	}
	budget := docxImageBudget{}
	pages, visible := budget.pages(text.String(), images)
	if len(pages) != 8 || len(visible) != 10 || !visible["img_7"] || visible["img_8"] {
		t.Fatal(pages, visible)
	}
	budget.bytes = (12 << 20) - 1
	if pages, visible := budget.pages("[IMG:img_0]", images); len(pages) != 0 || visible["img_0"] || len(visible) != 1 {
		t.Fatal("document budget ignored")
	}
}

func TestDocxUnreviewedBitmapPolicy(t *testing.T) {
	key := "source.png"
	local := ParseDocxQuestionsLocally("1. [IMG:img_1]求面积\n2. 计算 1+1", "", []string{"img_1"})
	if local[0].FigureKind == "illustration" || docxPoolStatus(local[0], &key) != "incomplete" || docxPoolStatus(local[1], nil) != "verified" {
		t.Fatal(local)
	}
	for _, tc := range []struct {
		kind            string
		sent            bool
		spoiler, review any
	}{
		{"geometry", true, false, false}, {"chart", true, false, false},
		{"circuit", true, false, false}, {"function_plot", true, false, false},
		{"illustration", false, false, false}, {"illustration", true, true, false},
		{"illustration", true, false, true}, {"illustration", true, nil, false},
		{"illustration", true, false, nil}, {"unknown", true, false, false},
	} {
		item := map[string]any{"stemLatex": "求面积", "figureImageId": "img_1", "figureKind": tc.kind,
			"figureSpoiler": tc.spoiler, "figureNeedsReview": tc.review}
		qs, err := decodeDocxAIQuestions(map[string]any{"questions": []any{item}}, map[string]bool{"img_1": tc.sent}, false)
		if err != nil || len(qs) != 1 {
			t.Fatal(err)
		}
		q := qs[0]
		if docxPoolStatus(q, &key) != "incomplete" || q.FigureKind == "illustration" || q.AnswerSource != "none" || q.AnswerLatex+q.AnalysisLatex != "" {
			t.Fatalf("unsafe result for %+v: %+v", tc, q)
		}
	}
}

func TestDocxMissingFigureIsNotAnAnswer(t *testing.T) {
	raw := json.RawMessage(`{"questions":[{"stemLatex":"求面积","answerLatex":"缺少原图，无法确定面积","analysisLatex":"待补图"},{"stemLatex":"判断","answerLatex":"没有轴对称图形"}]}`)
	qs, err := decodeDocxAIQuestions(raw, nil, false)
	if err != nil || len(qs) != 2 || !qs[0].figureUnknown || qs[0].AnswerSource != "none" || qs[0].AnswerLatex+qs[0].AnalysisLatex != "" ||
		qs[1].AnswerLatex != "没有轴对称图形" || qs[1].AnswerSource != "ai_generated" {
		t.Fatal(qs, err)
	}
}

func TestDocxNestedModelKeysCannotBecomeAssets(t *testing.T) {
	raw := json.RawMessage(`{"questions":[{"stemLatex":"组合题","structuredOptions":[{"key":"A","figureImageKey":"external"}],"parts":[{"stemLatex":"面积","figureKind":"chart","figureImageKey":"external","answerLatex":"原图缺失","structuredOptions":[{"key":"B","figureImageKey":"external"}]}]}]}`)
	qs, err := decodeDocxAIQuestions(raw, nil, false)
	if err != nil || len(qs) != 1 {
		t.Fatal(err)
	}
	q := qs[0]
	part := q.Parts[0]
	if docxPoolStatus(q, nil) != "incomplete" || q.StructuredOptions[0].FigureImageKey != nil || part.FigureImageKey != nil ||
		part.StructuredOptions[0].FigureImageKey != nil || part.FigureKind != "chart" || part.AnswerLatex != "" {
		t.Fatal(q)
	}
}
