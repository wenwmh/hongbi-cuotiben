package qno_test

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

// @regression HB-REG-CARBON-AUDIT-20270101
func TestDisplayBareNoAndCanonicalSlotNo(t *testing.T) {
	if got := qno.DisplayBareNo(" 1（2）（①） "); got != "1(2)(1)" {
		t.Fatalf("DisplayBareNo circled = %q, want 1(2)(1)", got)
	}
	// DisplayBareNo preserves case and internal delimiters for content_fingerprint stability.
	if got := qno.DisplayBareNo("1A"); got != "1A" {
		t.Fatalf("DisplayBareNo(1A) = %q, want 1A", got)
	}

	equivGroups := [][]string{
		{"1(2)①", "1(2)(1)", "1（2）①", "1（2）（①）", " 第 1(2)① 题. "},
		{"18", "18.", "１８。", "第18题", "第 18 题．"},
		{"1a", "1A", "１Ａ", "第1A题."},
		{"1.2", "1、2", "1．2", "第1、2题"},
	}
	for _, grp := range equivGroups {
		want := grp[0]
		if want == "1(2)①" {
			want = "1(2)(1)"
		}
		for _, raw := range grp {
			if got := qno.CanonicalSlotNo(raw); got != want {
				t.Fatalf("CanonicalSlotNo(%q) = %q, want %q", raw, got, want)
			}
		}
	}

	// "1、2" must NEVER collapse to "12", and "18.1" must NEVER collapse to "18".
	if qno.CanonicalSlotNo("1、2") == qno.CanonicalSlotNo("12") {
		t.Fatalf("1、2 collided with 12: %q", qno.CanonicalSlotNo("1、2"))
	}
	if qno.CanonicalSlotNo("18.1") == qno.CanonicalSlotNo("18") {
		t.Fatalf("18.1 collided with 18: %q", qno.CanonicalSlotNo("18.1"))
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestPartSubKeyPreservesCircledTier(t *testing.T) {
	if gotParen, gotCirc := qno.PartSubKey("(1)"), qno.PartSubKey("①"); gotParen != "(1)" || gotCirc != "[1]" || gotParen == gotCirc {
		t.Fatalf("PartSubKey must distinguish (1) vs ①: paren=%q circ=%q", gotParen, gotCirc)
	}
	if got := qno.PartSubKey("（①）"); got != "[1]" {
		t.Fatalf("PartSubKey((①)) = %q, want [1]", got)
	}
	if gotA, gotB := qno.PartSubKey("18(1)(1)"), qno.PartSubKey("18(1)①"); gotA != "18(1)(1)" || gotB != "18(1)[1]" || gotA == gotB {
		t.Fatalf("PartSubKey must distinguish 3-level 18(1)(1) vs 18(1)①: a=%q b=%q", gotA, gotB)
	}
	if got := qno.PartSubKey("（2）②"); got != "(2)[2]" {
		t.Fatalf("PartSubKey((2)②) = %q, want (2)[2]", got)
	}
	// External CanonicalSlotNo compatibility must remain intact.
	if qno.CanonicalSlotNo("①") != "(1)" {
		t.Fatalf("CanonicalSlotNo(①) regressed: %q", qno.CanonicalSlotNo("①"))
	}
}
