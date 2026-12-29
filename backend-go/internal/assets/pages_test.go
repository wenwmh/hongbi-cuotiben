package assets

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func TestPageKeyPriority(t *testing.T) {
	p := Page{kind: "submission", setID: "render", number: 12, full: "custom/full.jpg", preview: "custom/thumb.jpg"}
	want := []string{
		"custom/full.jpg",
		"submissions/render/pages/page-12-full.jpg",
		"pages/submission/render/12-full.jpg",
		"pages/submission/render/p-12-full.jpg",
		"custom/thumb.jpg",
		"submissions/render/pages/page-12-preview.jpg",
		"pages/submission/render/12-preview.jpg",
		"pages/submission/render/p-12-preview.jpg",
	}
	if got := p.keys("full", true); !slices.Equal(got, want) {
		t.Fatalf("submission keys: %v", got)
	}
	paper := Page{kind: "paper", setID: "p", number: 1, full: "papers/p/pages/page-1-full.jpg"}
	wantPaper := []string{
		"papers/p/pages/page-1-preview.jpg", "pages/paper/p/1-preview.jpg",
		"papers/p/pages/page-1-full.jpg", "pages/paper/p/1-full.jpg",
	}
	if got := paper.keys("preview", true); !slices.Equal(got, wantPaper) {
		t.Fatalf("paper keys: %v", got)
	}

	ctx := context.Background()
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range want {
		if err := store.Put(ctx, k, []byte(k)); err != nil {
			t.Fatal(err)
		}
	}
	for i, k := range want {
		if i == 4 {
			if _, err := p.ReadResolution(ctx, store, "full", 100); !errors.Is(err, storage.ErrNotFound) {
				t.Fatalf("must not promote preview as full: %v", err)
			}
		}
		got, data, err := p.Read(ctx, store, "full", 100)
		if err != nil || got != k || string(data) != k {
			t.Fatalf("want %q got %q, %q (%v)", k, got, data, err)
		}
		if err := store.Delete(ctx, k); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := p.Read(ctx, store, "full", 100); !errors.Is(err, storage.ErrNotFound) {
		t.Fatalf("expected missing page, got %v", err)
	}
	if err := store.Put(ctx, p.full, []byte("oversize")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := p.Read(ctx, store, "full", 1); !errors.Is(err, storage.ErrByteBudget) {
		t.Fatalf("byte limit must stop fallback, got %v", err)
	}
}

func TestRetireSubmissionPagesEmpty(t *testing.T) {
	keys, err := RetireSubmissionPages(context.Background(), nil, nil)
	if err != nil || len(keys) != 0 {
		t.Fatalf("empty batch: %v %v", keys, err)
	}
}
