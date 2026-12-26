// Package schema owns the exact SQL shared by the vNext migrator and sqlc.
package schema

import "embed"

//go:embed *.sql
var Files embed.FS
