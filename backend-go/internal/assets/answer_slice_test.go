package assets

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

func TestRejectMissingEvidence(t *testing.T) {
	if err := verifyCoverage(&pytools.CropSliceResponse{RegionCount: 1, Coverage: [][]int{{0, 2}}}, 3); err == nil {
		t.Fatal("missing middle region accepted")
	}
}
