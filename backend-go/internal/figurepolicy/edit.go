package figurepolicy

// PartMedia includes the part's own key and all of its option keys.
type PartMedia struct {
	ID, Kind string
	Keys     []string
}

// ExposesPartCrop checks both stable IDs and key ownership. Renaming a part
// or moving its crop to a top-level option must not bypass reclassification.
func ExposesPartCrop(before, after []PartMedia, optionKeys []string) bool {
	protected := make(map[string]bool)
	protectedIDs := make(map[string]bool)
	for _, part := range before {
		if VectorOnly(part.Kind) {
			protectedIDs[part.ID] = len(part.Keys) > 0
			for _, key := range part.Keys {
				protected[key] = true
			}
		}
	}
	for _, key := range optionKeys {
		if protected[key] {
			return true
		}
	}
	for _, part := range after {
		if VectorOnly(part.Kind) {
			continue
		}
		if hadCrop, wasVector := protectedIDs[part.ID]; wasVector && (hadCrop || len(part.Keys) > 0) {
			return true
		}
		for _, key := range part.Keys {
			if protected[key] {
				return true
			}
		}
	}
	return false
}
