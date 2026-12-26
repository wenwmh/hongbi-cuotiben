//go:build !linux

package exports

import "os"

// Non-Linux development hosts enforce the byte caps and write/sync errors.
func checkArchiveSpace(*os.File, int64) error { return nil }
