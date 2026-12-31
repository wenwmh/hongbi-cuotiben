package sqlcgen

// DB exposes the underlying DBTX (pool or transaction) for auxiliary schema columns.
func (q *Queries) DB() DBTX {
	return q.db
}
