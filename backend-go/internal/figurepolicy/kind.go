// Package figurepolicy defines which legacy questions require vector-only media.
package figurepolicy

import "strings"

// VectorOnly also covers vNext names received before the legacy DB enum is widened.
func VectorOnly(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "geometry", "function_plot", "chart", "circuit", "number_line", "coordinate", "solid_geometry", "statistical_chart":
		return true
	}
	return false
}

// ReusableImageKey prevents legacy free-grading crops from becoming question
// media when a mistake is copied or exported without its original kind.
func ReusableImageKey(kind string, key *string) *string {
	if VectorOnly(kind) || (key != nil && strings.HasPrefix(*key, "mistakes/cropped/")) {
		return nil
	}
	return key
}
