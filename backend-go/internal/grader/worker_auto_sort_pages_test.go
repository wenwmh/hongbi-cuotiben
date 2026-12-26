package grader

import (
	"context"
	"encoding/base64"
	"testing"
	"time"
)

type recordingStore struct {
	objects map[string][]byte
}

func (s *recordingStore) Put(_ context.Context, key string, data []byte) error {
	if s.objects == nil {
		s.objects = make(map[string][]byte)
	}
	s.objects[key] = append([]byte(nil), data...)
	return nil
}

func TestValidSortOrderAndSamePageOrder(t *testing.T) {
	cases := []struct {
		name  string
		order []int
		n     int
		want  bool
	}{
		{name: "identity", order: []int{0, 1, 2}, n: 3, want: true},
		{name: "permutation", order: []int{2, 0, 1}, n: 3, want: true},
		{name: "short", order: []int{0, 1}, n: 3, want: false},
		{name: "duplicate index", order: []int{0, 0, 2}, n: 3, want: false},
		{name: "out of range", order: []int{0, 1, 3}, n: 3, want: false},
		{name: "negative", order: []int{-1, 1, 2}, n: 3, want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := validSortOrder(tc.order, tc.n); got != tc.want {
				t.Fatalf("validSortOrder(%v,%d)=%v, want %v", tc.order, tc.n, got, tc.want)
			}
		})
	}
	if !samePageOrder([]int{0, 1, 2}) {
		t.Fatal("identity order should be treated as unchanged")
	}
	if samePageOrder([]int{1, 0, 2}) {
		t.Fatal("reordered pages should not be treated as unchanged")
	}
}

func TestAutoSortEligibleSources(t *testing.T) {
	if !autoSortEligibleSources([]autoSortSourceAsset{
		{Name: "1.jpg", Mime: "image/jpeg"},
		{Name: "2.png", Mime: "image/png"},
	}) {
		t.Fatal("unconfirmed image sources should be eligible")
	}
	if autoSortEligibleSources([]autoSortSourceAsset{
		{Name: "1.jpg", Mime: "image/jpeg"},
		{Name: "2.jpg", Mime: "image/jpeg", OrderConfirmed: true},
	}) {
		t.Fatal("confirmed order must disable auto sort")
	}
	if autoSortEligibleSources([]autoSortSourceAsset{
		{Name: "1.jpg", Mime: "image/jpeg"},
		{Name: "paper.pdf", Mime: "application/pdf"},
	}) {
		t.Fatal("non-image sources must disable auto sort")
	}
}

func TestRewriteSortedRenderedPages(t *testing.T) {
	fullA := []byte("full-page-a")
	fullB := []byte("full-page-b")
	fullC := []byte("full-page-c")
	previewA := []byte("preview-page-a")
	previewB := []byte("preview-page-b")
	rendered := []RenderedPageMeta{
		{
			PageIndex: 1, SourceFileIndex: 0, WidthPx: 100, HeightPx: 200, RotationDeg: 0,
			Base64Full: base64.StdEncoding.EncodeToString(fullA), Base64Preview: base64.StdEncoding.EncodeToString(previewA),
		},
		{
			PageIndex: 2, SourceFileIndex: 1, WidthPx: 101, HeightPx: 201, RotationDeg: 90,
			Base64Full: base64.StdEncoding.EncodeToString(fullB), Base64Preview: base64.StdEncoding.EncodeToString(previewB),
		},
		{
			PageIndex: 3, SourceFileIndex: 2, WidthPx: 102, HeightPx: 202, RotationDeg: 180,
			Base64Full: base64.StdEncoding.EncodeToString(fullC), Base64Preview: "",
		},
	}
	store := &recordingStore{}
	out, err := rewriteSortedRenderedPages(context.Background(), store, "page-set-1", rendered, []int{2, 0, 1})
	if err != nil {
		t.Fatalf("rewriteSortedRenderedPages: %v", err)
	}
	if len(out) != 3 {
		t.Fatalf("len(out)=%d, want 3", len(out))
	}
	wantSources := []int32{2, 0, 1}
	wantFull := [][]byte{fullC, fullA, fullB}
	wantPreview := [][]byte{fullC, previewA, previewB}
	for i := range out {
		pageIndex := int32(i + 1)
		if out[i].PageIndex != pageIndex || out[i].SourceFileIndex != wantSources[i] {
			t.Fatalf("out[%d] page=%d source=%d, want page=%d source=%d",
				i, out[i].PageIndex, out[i].SourceFileIndex, pageIndex, wantSources[i])
		}
		wantFullKey := SubmissionPageKey("page-set-1", i+1, "full")
		wantPreviewKey := SubmissionPageKey("page-set-1", i+1, "preview")
		if out[i].FullImageKey != wantFullKey || out[i].PreviewImageKey != wantPreviewKey {
			t.Fatalf("out[%d] keys=(%q,%q), want (%q,%q)",
				i, out[i].FullImageKey, out[i].PreviewImageKey, wantFullKey, wantPreviewKey)
		}
		if string(store.objects[wantFullKey]) != string(wantFull[i]) {
			t.Fatalf("stored full page %d=%q, want %q", i+1, store.objects[wantFullKey], wantFull[i])
		}
		if string(store.objects[wantPreviewKey]) != string(wantPreview[i]) {
			t.Fatalf("stored preview page %d=%q, want %q", i+1, store.objects[wantPreviewKey], wantPreview[i])
		}
	}
	if out[1].RotationDeg != 0 || out[1].WidthPx != 100 {
		t.Fatalf("page metadata not carried with source page: %+v", out[1])
	}
}

func TestRewriteSortedRenderedPagesRejectsMissingFull(t *testing.T) {
	rendered := []RenderedPageMeta{{PageIndex: 1}, {PageIndex: 2, Base64Full: base64.StdEncoding.EncodeToString([]byte("x"))}}
	if _, err := rewriteSortedRenderedPages(context.Background(), &recordingStore{}, "set", rendered, []int{0, 1}); err == nil {
		t.Fatal("expected error for missing full image payload")
	}
}

func TestAutoSortSwitchAndTimeoutBounds(t *testing.T) {
	t.Setenv("GRADE_AUTO_SORT_PAGES", "1")
	if !autoSortEnabled(&WorkerDeps{}) {
		t.Fatal("GRADE_AUTO_SORT_PAGES=1 should enable auto sort")
	}
	t.Setenv("GRADE_AUTO_SORT_PAGES", "0")
	if autoSortEnabled(&WorkerDeps{}) {
		t.Fatal("GRADE_AUTO_SORT_PAGES=0 should keep auto sort disabled")
	}
	if !autoSortEnabled(&WorkerDeps{AutoSortPages: true}) {
		t.Fatal("explicit dependency override should enable auto sort")
	}

	t.Setenv("GRADE_AUTO_SORT_TIMEOUT_MS", "10")
	if got := autoSortTimeout(&WorkerDeps{}); got != 5*time.Second {
		t.Fatalf("low timeout clamp=%s, want 5s", got)
	}
	t.Setenv("GRADE_AUTO_SORT_TIMEOUT_MS", "9999999")
	if got := autoSortTimeout(&WorkerDeps{}); got != 90*time.Second {
		t.Fatalf("high timeout clamp=%s, want 90s", got)
	}
	t.Setenv("GRADE_AUTO_SORT_TIMEOUT_MS", "not-a-number")
	if got := autoSortTimeout(&WorkerDeps{}); got != defaultAutoSortTimeout {
		t.Fatalf("invalid timeout fallback=%s, want %s", got, defaultAutoSortTimeout)
	}
	if got := autoSortTimeout(&WorkerDeps{AutoSortTimeout: 123 * time.Millisecond}); got != 123*time.Millisecond {
		t.Fatalf("explicit timeout=%s, want 123ms", got)
	}
}
