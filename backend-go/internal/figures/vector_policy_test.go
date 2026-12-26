package figures

import "testing"

func TestRecropVectorConflict(t *testing.T) {
	for _, mode := range []figureTxMode{modeRecropStem, modeRecropOption} {
		_, err := buildEntityPatch("choice", "geometry", nil, nil, nil, nil, nil, "image", nil, nil, "auto", nil, figureMutationReq{Mode: mode, NextKey: "crop.jpg"}, func(*string) {})
		if err == nil {
			t.Fatal("allowed crop", mode)
		}
	}
}

func TestClearDoesNotEnableGeometryRecrop(t *testing.T) {
	patch, err := buildEntityPatch("choice", "geometry", nil, nil, nil, nil, nil, "image", nil, nil, "auto", nil, figureMutationReq{Mode: modeClearStem}, func(*string) {})
	if err != nil || patch.figureKind != "geometry" {
		t.Fatalf("lost classification: %+v %v", patch, err)
	}
}
