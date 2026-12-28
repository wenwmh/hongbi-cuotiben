package figurepolicy

import "regexp"

var StrongStemCue = regexp.MustCompile(`(?:如图|如图所示|下图|上图|右图|左图|见图|见上图|见下图|图中)`)

// A vector-only stem can rely on actual option or part diagrams, except
// when the stem explicitly refers to its own figure.
func RequiresStemVector(stem string, hasOtherVector bool) bool {
	return !hasOtherVector || StrongStemCue.MatchString(stem)
}

func RequiresPartVector(kind string, hasOptionVector bool) bool {
	return VectorOnly(kind) && !hasOptionVector
}
