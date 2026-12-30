package sqlcgen

import "context"

// ExtractTopicPaths uses the same owner-scoped connection as template lookup.
// Include subject for multi-subject teachers. Keep the nearest ancestors when
// a path is unusually deep and bound recursion even for malformed old trees.
func (q *Queries) ExtractTopicPaths(ctx context.Context, owner string) ([][]string, error) {
	rows, err := q.db.Query(ctx, `WITH RECURSIVE popular AS (
   SELECT n.id,n.subject,n.name,n.parent_id,n.sort_order,count(l.question_id) AS uses
   FROM taxonomy_nodes n LEFT JOIN question_taxonomy_links l ON l.node_id=n.id
   WHERE n.owner_id=$1 AND btrim(n.name)<>''
   GROUP BY n.id ORDER BY uses DESC,n.sort_order,n.name,n.id LIMIT 150
 ), paths AS (
   SELECT id,parent_id,ARRAY[name] AS names FROM popular
   UNION ALL
   SELECT p.id,n.parent_id,array_prepend(n.name,p.names)
   FROM paths p JOIN taxonomy_nodes n ON n.id=p.parent_id
   WHERE n.owner_id=$1 AND cardinality(p.names)<12
 )
 SELECT array_prepend(t.subject,p.names)
 FROM popular t JOIN paths p ON p.id=t.id
 WHERE p.parent_id IS NULL OR cardinality(p.names)=12
 ORDER BY t.uses DESC,t.sort_order,t.name,t.id`, owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var paths [][]string
	for rows.Next() {
		var path []string
		if err := rows.Scan(&path); err != nil {
			return nil, err
		}
		paths = append(paths, path)
	}
	return paths, rows.Err()
}
