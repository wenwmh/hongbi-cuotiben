package pool

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"unicode"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type taxonomyNode struct {
	ID            string  `json:"id"`
	ParentID      *string `json:"parentId"`
	Name          string  `json:"name"`
	Subject       string  `json:"subject"`
	SortOrder     int32   `json:"sortOrder"`
	QuestionCount int     `json:"questionCount"`
}

func (s *Service) listTaxonomy(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	query := r.URL.Query()
	subject := strings.TrimSpace(query.Get("subject"))
	if !validSafeText(subject, 200) {
		return errBad("学科名称无效")
	}
	rows, err := s.pool.Query(r.Context(), `SELECT n.id,n.parent_id,n.name,n.subject,n.sort_order,count(l.question_id)
 FROM taxonomy_nodes n LEFT JOIN question_taxonomy_links l ON n.id=l.node_id
 WHERE n.owner_id=$1 AND btrim(n.name)<>'' AND (NOT $2::boolean OR n.subject=$3)
 GROUP BY n.id ORDER BY (n.subject='') ASC,n.subject,n.sort_order,n.name,n.id`, actor.ID, query.Has("subject"), subject)
	if err != nil {
		return err
	}
	nodes, err := pgx.CollectRows(rows, pgx.RowToStructByPos[taxonomyNode])
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, nodes)
	return nil
}

// Serialize moves for one teacher before reading ancestors. Two simultaneous
// moves of siblings under one another must never both pass validation.
func (s *Service) taxonomyTx(ctx context.Context, owner string, fn func(pgx.Tx) error) error {
	_, err := withLockOrderRetry(ctx, func() (struct{}, error) {
		return struct{}{}, pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('taxonomy:' || $1::text,0))`, owner); err != nil {
				return err
			}
			return fn(tx)
		})
	})
	return err
}

func checkTaxonomyParent(id, parent string, parents map[string]string) error {
	seen := map[string]bool{id: true}
	for parent != "" {
		if seen[parent] {
			return errConflict("不能将考点移到自身或下级分类中")
		}
		seen[parent] = true
		next, ok := parents[parent]
		if !ok {
			return errBad("上级分类不存在或学科不符")
		}
		parent = next
	}
	return nil
}

func validateParent(ctx context.Context, tx pgx.Tx, owner string, node taxonomyNode) error {
	if node.ParentID == nil {
		return nil
	}
	if !validateID(*node.ParentID) {
		return errBad("上级分类无效")
	}
	rows, err := tx.Query(ctx, `WITH RECURSIVE ancestors AS (
 SELECT id,parent_id FROM taxonomy_nodes WHERE owner_id=$1 AND subject=$2 AND id=$3
 UNION SELECT n.id,n.parent_id FROM taxonomy_nodes n JOIN ancestors a ON n.id=a.parent_id
 WHERE n.owner_id=$1 AND n.subject=$2)
 SELECT id,coalesce(parent_id,'') FROM ancestors`, owner, node.Subject, *node.ParentID)
	if err != nil {
		return err
	}
	defer rows.Close()
	parents := map[string]string{}
	for rows.Next() {
		var id, parent string
		if err := rows.Scan(&id, &parent); err != nil {
			return err
		}
		parents[id] = parent
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return checkTaxonomyParent(node.ID, *node.ParentID, parents)
}

type taxonomyPatch struct {
	Name      OptRaw          `json:"name"`
	ParentID  json.RawMessage `json:"parentId"`
	SortOrder OptRaw          `json:"sortOrder"`
}

type taxonomyCreate struct {
	taxonomyPatch
	Subject OptRaw `json:"subject"`
}

func taxonomyControl(r rune) bool {
	return unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp)
}

func (e taxonomyPatch) apply(n *taxonomyNode) error {
	if !e.Name.Set && !e.SortOrder.Set && e.ParentID == nil {
		return errBad("请选择要修改的考点属性")
	}
	if e.Name.Set {
		raw, err := parseOptString(e.Name, "")
		name, ok := validSafeTrimmed(raw, 1, 200)
		if err != nil || !ok || strings.IndexFunc(raw, taxonomyControl) >= 0 {
			return errBad("考点名称应为 1 至 200 个字符，不能包含换行或控制字符")
		}
		n.Name = name
	}
	if e.ParentID != nil && json.Unmarshal(e.ParentID, &n.ParentID) != nil {
		return errBad("上级分类无效")
	}
	if e.SortOrder.Set && (e.SortOrder.Null || json.Unmarshal(e.SortOrder.Raw, &n.SortOrder) != nil) {
		return errBad("排序须为整数")
	}
	return nil
}

func (s *Service) writeTaxonomy(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	ctx, owner := r.Context(), actor.ID
	id := chi.URLParam(r, "id")
	create := r.Method == http.MethodPost
	if create {
		id = uuid.NewString()
	} else if !validateID(id) {
		return errBad("考点编号无效")
	}
	var input taxonomyCreate
	if create {
		if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &input); err != nil {
			return err
		}
		if !input.Name.Set {
			return errBad("请填写考点名称")
		}
	} else if r.Method == http.MethodPatch {
		if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &input.taxonomyPatch); err != nil {
			return err
		}
	}
	subject, err := parseOptString(input.Subject, "")
	if err != nil || !validSafeText(subject, 200) || strings.IndexFunc(subject, taxonomyControl) >= 0 {
		return errBad("学科名称无效")
	}
	var node taxonomyNode
	err = s.taxonomyTx(ctx, owner, func(tx pgx.Tx) error {
		node = taxonomyNode{ID: id, Subject: strings.TrimSpace(subject)}
		if !create {
			err := tx.QueryRow(ctx, `SELECT parent_id,name,subject,sort_order,
     (SELECT count(*) FROM question_taxonomy_links WHERE node_id=$1)
     FROM taxonomy_nodes WHERE id=$1 AND owner_id=$2 FOR UPDATE`, id, owner).
				Scan(&node.ParentID, &node.Name, &node.Subject, &node.SortOrder, &node.QuestionCount)
			if db.IsNotFound(err) {
				return errNotFound("考点不存在")
			}
			if err != nil {
				return err
			}
		}
		if r.Method == http.MethodDelete {
			return deleteTaxonomy(ctx, tx, owner, node)
		}
		if err := input.apply(&node); err != nil {
			return err
		}
		if err := validateParent(ctx, tx, owner, node); err != nil {
			return err
		}
		if create {
			if _, err := tx.Exec(ctx, `INSERT INTO taxonomy_nodes(id,owner_id,subject,parent_id,name,sort_order)
    VALUES ($1,$2,$3,$4,$5,$6)`, id, owner, node.Subject, node.ParentID, node.Name, node.SortOrder); err != nil {
				return err
			}
			return tx.QueryRow(ctx, `SELECT count(*) FROM question_taxonomy_links WHERE node_id=$1`, id).Scan(&node.QuestionCount)
		}
		_, err := tx.Exec(ctx, `UPDATE taxonomy_nodes SET parent_id=$3,name=$4,sort_order=$5
   WHERE id=$1 AND owner_id=$2`, id, owner, node.ParentID, node.Name, node.SortOrder)
		return err
	})
	if db.IsUniqueViolation(err) {
		return errConflict("该学科已存在同名考点")
	}
	if err != nil {
		return err
	}
	switch r.Method {
	case http.MethodDelete:
		w.WriteHeader(http.StatusNoContent)
	case http.MethodPost:
		s.bridge.WriteJSON(w, http.StatusCreated, node)
	default:
		s.bridge.WriteJSON(w, http.StatusOK, node)
	}
	return nil
}

func deleteTaxonomy(ctx context.Context, tx pgx.Tx, owner string, n taxonomyNode) error {
	var children bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM taxonomy_nodes WHERE parent_id=$1)`, n.ID).Scan(&children); err != nil {
		return err
	}
	if children {
		return errConflict("请先移动或删除下级考点")
	}
	// Updating questions.topic_ids BEFORE deleting from taxonomy_nodes invokes the
	// 0027/0034 triggers while the node name is still resolvable: the deleted official
	// label is cleanly removed, the next primary is promoted, and any unadopted AI
	// candidate suggestions in knowledge_points remain preserved.
	_, err := tx.Exec(ctx, `WITH locked AS (
 SELECT id FROM questions WHERE owner_id=$1 AND subject=$2 AND topic_ids ? $3::text
 ORDER BY id COLLATE "C" FOR UPDATE)
 UPDATE questions q SET topic_ids=q.topic_ids - $3::text,updated_at=clock_timestamp()
 FROM locked WHERE q.id=locked.id`, owner, n.Subject, n.ID)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `DELETE FROM taxonomy_nodes WHERE id=$1 AND owner_id=$2`, n.ID, owner)
	return err
}

type taxonomyPrune struct {
	Subject OptRaw `json:"subject"`
}

func (s *Service) pruneTaxonomy(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var input taxonomyPrune
	if r.ContentLength > 0 {
		if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &input); err != nil {
			return err
		}
	}
	subject, err := parseOptString(input.Subject, "")
	if err != nil || !validSafeText(subject, 200) || strings.IndexFunc(subject, taxonomyControl) >= 0 {
		return errBad("学科名称无效")
	}
	filterSubject := input.Subject.Set && !input.Subject.Null
	subject = strings.TrimSpace(subject)
	ctx := r.Context()
	var deleted int64
	err = s.taxonomyTx(ctx, actor.ID, func(tx pgx.Tx) error {
		tag, execErr := tx.Exec(ctx, `DELETE FROM taxonomy_nodes n
 WHERE n.owner_id=$1
   AND (NOT $2::boolean OR n.subject=$3)
   AND NOT EXISTS (SELECT 1 FROM taxonomy_nodes c WHERE c.parent_id=n.id)
   AND NOT EXISTS (SELECT 1 FROM question_taxonomy_links l WHERE l.node_id=n.id)`,
			actor.ID, filterSubject, subject)
		if execErr != nil {
			return execErr
		}
		deleted = tag.RowsAffected()
		return nil
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, map[string]int64{"deleted": deleted})
	return nil
}
