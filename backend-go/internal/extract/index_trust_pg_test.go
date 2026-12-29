package extract

import (
	"context"
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestPGDocxStrictEditionAndRecognitionSpace(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	owner, _ := seedTeacherAndProvider(t, h, box, "https://example.invalid")
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	service := Service{pool: h.Pool, q: sqlcgen.New(h.Pool), store: store, box: box}
	keys := map[string]string{"one": "figures/one.png", "copy": "figures/copy.png", "two": "figures/two.png", "bad": "figures/bad.png"}
	for id, width := range map[string]int{"one": 40, "copy": 40, "two": 50} {
		if err := store.Put(ctx, keys[id], makeSmallPNG(t, width, 30)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Put(ctx, keys["bad"], []byte("corrupt image")); err != nil {
		t.Fatal(err)
	}
	keys["absent"] = "figures/absent.png"
	batch := make([]PreparedDocxQuestion, 0)
	for i, id := range []string{"one", "copy", "two", "one", "one", "bad", "bad", "absent", "absent", "missing", "missing"} {
		q := buildPreparedDocxQ(fmt.Sprint(i+1), "written", 5, "如图求三角形面积", nil, "12", "底乘高除二", id)
		q.FigureKind, q.cleanIllustration = "illustration", true
		if i == 3 {
			q.AnswerLatex = "13"
		}
		if i == 4 {
			q.AnalysisLatex = "先补成矩形"
		}
		batch = append(batch, q)
	}
	save := func(items []PreparedDocxQuestion) []string {
		t.Helper()
		_, views, _, err := service.persistDocxPaperTx(ctx, ctx, owner, uuid.NewString(), "几何", "数学", nil, []figures.SourceFile{}, []figures.SourceFile{}, items, keys)
		if err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, v := range views {
			ids = append(ids, *v.QuestionID)
		}
		return ids
	}
	first := save(batch)
	var status string
	if err := h.Pool.QueryRow(ctx, "SELECT pool_status FROM questions WHERE id=$1", first[0]).Scan(&status); err != nil || status != "candidate" {
		t.Fatalf("illustration must await confirmation: %q %v", status, err)
	}
	for i := 5; i < len(batch); i++ {
		if !batch[i].figureUnknown {
			t.Fatalf("unreadable image %d was treated as known", i)
		}
	}
	second := save(batch)
	for i, id := range first {
		if (i < 5) != (second[i] == id) {
			t.Fatalf("wrong cross-paper reuse at %d", i)
		}
		for j := 0; j < i; j++ {
			if (first[j] == id) != (i == 1 && j == 0) {
				t.Fatalf("wrong batch reuse %d,%d", j, i)
			}
		}
	}
	p := figures.QuestionPart{ID: "a", PartNo: "1", StemLatex: "求高", Kind: "written", MaxScore: 5, AnswerLatex: "3"}
	q := batch[0]
	q.Parts = []figures.QuestionPart{p}
	partID := save([]PreparedDocxQuestion{q})[0]
	q.Parts[0].AnswerLatex = "4"
	if partID == save([]PreparedDocxQuestion{q})[0] {
		t.Fatal("merged distinct part solutions")
	}

	// A perfect cosine in a foreign space must contribute nothing even when
	// the trigram filter independently admits the row.
	needle := "如图求三角形周长"
	vec := pgvector.NewVector(agent.LocalTextEmbedding1536(needle))
	if _, err := h.Pool.Exec(ctx, `UPDATE questions SET embedding=$1,embedding_space='foreign' WHERE owner_id=$2`, vec, owner); err != nil {
		t.Fatal(err)
	}
	rows, err := service.q.SearchSimilarPaperQuestionsByVector(ctx, sqlcgen.SearchSimilarPaperQuestionsByVectorParams{
		OwnerID: owner, Similarity: needle, Column3: vec.String(), EmbeddingSpace: agent.LocalEmbeddingSpace, Limit: 3,
	})
	if err != nil || len(rows) == 0 || rows[0].VecSim != 0 {
		t.Fatalf("foreign paper scores: %+v %v", rows, err)
	}
	if _, err := h.Pool.Exec(ctx, `INSERT INTO mistakes(id,owner_id,title,stem_latex,normalized_text,embedding,embedding_space,created_at,updated_at)
 VALUES('foreign', $1,'几何','如图求三角形面积','如图求三角形面积',$2,'foreign',now(),now())`, owner, vec); err != nil {
		t.Fatal(err)
	}
	mistakes, err := service.q.SearchSimilarMistakesByVector(ctx, sqlcgen.SearchSimilarMistakesByVectorParams{
		OwnerID: owner, Similarity: needle, Column3: vec.String(), EmbeddingSpace: agent.LocalEmbeddingSpace, Limit: 3,
	})
	if err != nil || len(mistakes) != 1 || mistakes[0].VecSim != 0 {
		t.Fatalf("foreign mistake scores: %+v %v", mistakes, err)
	}
}

func TestDocxUnresolvedImageReferences(t *testing.T) {
	doc := DocxExtractResult{imageReferences: 1, Text: "1. 求面积"}
	if doc.allImagesAssigned(nil) {
		t.Fatal("missing relationship was treated as no figure")
	}
	doc.Text += "[IMG:img_1]"
	if doc.allImagesAssigned([]PreparedDocxQuestion{{FigureImageID: "img_2"}}) {
		t.Fatal("wrong image assignment")
	}
	if !doc.allImagesAssigned([]PreparedDocxQuestion{{FigureImageID: "img_1"}}) {
		t.Fatal("valid image assignment")
	}
	input := map[string]any{"questions": []any{map[string]any{"stemLatex": "求面积", "analysisLatex": "[IMG:img_1]"}}}
	questions, err := decodeDocxAIQuestions(input, nil, false)
	if err != nil || len(questions) != 1 || !questions[0].figureUnknown {
		t.Fatalf("stripped solution image: %+v %v", questions, err)
	}
}
