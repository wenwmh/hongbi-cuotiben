package pool

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

// @regression HB-REG-REAL-E2E-20261229
func TestTaxonomyPatch(t *testing.T) {
	parent := "parent"
	for _, body := range []string{
		`{}`, `{"name":null,"sortOrder":1}`, `{"name":"圆","sortOrder":null}`,
		`{"name":"圆\n"}`, `{"name":"圆\u0085心"}`, `{"name":"\u202e直径"}`, `{"sortOrder":2147483648}`,
		`{"name":"` + strings.Repeat("a", 201) + `"}`,
	} {
		var patch taxonomyPatch
		if err := json.Unmarshal([]byte(body), &patch); err != nil {
			t.Fatal(err)
		}
		if patch.apply(&taxonomyNode{}) == nil {
			t.Errorf("accepted invalid patch %s", body)
		}
	}
	var patch taxonomyPatch
	if err := json.Unmarshal([]byte(`{"parentId":null,"sortOrder":0}`), &patch); err != nil {
		t.Fatal(err)
	}
	node := taxonomyNode{ParentID: &parent, Name: "圆", SortOrder: 2}
	if err := patch.apply(&node); err != nil || node.ParentID != nil || node.SortOrder != 0 || node.Name != "圆" {
		t.Fatalf("move to root: %+v %v", node, err)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestTaxonomyParent(t *testing.T) {
	parents := map[string]string{"a": "", "b": "a", "c": "b", "x": "y", "y": "x"}
	for _, parent := range []string{"a", "b", "c", "x", "missing"} {
		if checkTaxonomyParent("a", parent, parents) == nil {
			t.Errorf("accepted invalid parent %q", parent)
		}
	}
	if checkTaxonomyParent("c", "a", parents) != nil || checkTaxonomyParent("b", "", parents) != nil {
		t.Fatal("valid move rejected")
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestTaxonomyPrimaryOrder(t *testing.T) {
	current := []string{"z", "c"}
	selected := []string{"c", "b", "a"}
	for mode, want := range map[string][]string{"append": {"z", "c", "b", "a"}, "replace": {"c", "b", "a"}} {
		got := orderedTopics(current, selected, mode)
		if !slices.Equal(got, want) || !slices.Equal(orderedTopics(got, selected, mode), want) {
			t.Fatalf("%s: %v", mode, got)
		}
	}
}
