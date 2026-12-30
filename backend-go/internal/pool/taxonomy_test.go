package pool

import (
	"slices"
	"testing"
)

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
