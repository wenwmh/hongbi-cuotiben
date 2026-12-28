package pool

import (
	"context"
	"net/http"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

type GenerationCoverage struct {
	OwnerID string `json:"ownerId"`
	Corpus  string `json:"corpus"`
	Role    string `json:"role"`
	ID      string `json:"generationId"`
	Space   string `json:"space"`
	Total   int    `json:"total"`
	Ready   int    `json:"ready"`
	Missing int    `json:"missing"`
	Failed  int    `json:"failed"`
	Reason  string `json:"reason"`
}

// Count from primary rows, including missing documents, missing leases and stale vectors.
const coverageSQL = `WITH sources AS (
 SELECT owner_id,'questions' AS corpus,id FROM questions WHERE pool_status<>'incomplete'
 UNION ALL SELECT owner_id,'mistakes',id FROM mistakes
), scopes AS (
 SELECT owner_id,corpus FROM sources UNION SELECT owner_id,corpus FROM search_route_bindings
)
SELECT s.owner_id,s.corpus,coalesce(route.role,'none'),coalesce(g.id,''),coalesce(g.space,''),
 count(src.id),count(v.document_id) FILTER(WHERE e.state='ready'),
 count(src.id) FILTER (WHERE e.document_id IS NULL OR (e.state='ready' AND v.document_id IS NULL)),
 count(*) FILTER (WHERE e.state='failed' OR (e.state='running' AND e.attempts>=6 AND e.next_retry<=now())),coalesce(min(e.error_code),'')
FROM scopes s
JOIN users u ON u.id=s.owner_id AND NOT u.disabled
LEFT JOIN search_route_bindings r USING(owner_id,corpus)
LEFT JOIN LATERAL (VALUES ('active',r.active_generation_id),('building',r.building_generation_id),
 ('previous',r.previous_generation_id)) route(role,id) ON route.id IS NOT NULL
LEFT JOIN search_generations g ON g.id=route.id
LEFT JOIN sources src ON src.owner_id=s.owner_id AND src.corpus=s.corpus
LEFT JOIN search_documents d ON d.owner_id=s.owner_id AND d.kind=s.corpus AND d.source_id=src.id AND d.part_key=''
LEFT JOIN search_generation_entries e ON e.document_id=d.id AND e.generation_id=g.id AND e.input_hash=d.input_hash
LEFT JOIN search_generation_embeddings v ON v.document_id=d.id AND v.generation_id=g.id AND v.input_hash=d.input_hash
WHERE ($1='' OR s.owner_id=$1 AND s.corpus=$2)
GROUP BY 1,2,3,4,5 ORDER BY 1,2,3`

func coverage(ctx context.Context, db agent.PolicyDB, owner, corpus string) ([]GenerationCoverage, error) {
	rows, err := db.Query(ctx, coverageSQL, owner, corpus)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[GenerationCoverage])
}

type generationCommand struct {
	OwnerID      string `json:"ownerId"`
	Corpus       string `json:"corpus"`
	Action       string `json:"action"`
	GenerationID string `json:"generationId"`
	Profile      string `json:"profile"`
}

func (s *Service) handleGeneration(w http.ResponseWriter, r *http.Request) error {
	if err := s.requireIndexAdmin(r); err != nil {
		return err
	}
	var cmd generationCommand
	if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &cmd); err != nil {
		return err
	}
	if !slices.Contains([]string{"build", "activate", "rollback", "reconcile", "retire"}, cmd.Action) ||
		(cmd.Action != "build" && !validateID(cmd.GenerationID)) || !validateID(cmd.OwnerID) || (cmd.Corpus != "questions" && cmd.Corpus != "mistakes") || (cmd.Profile != "" && cmd.Profile != "hash" && cmd.Profile != "configured") {
		return errBad("索引参数无效")
	}
	ctx := r.Context()
	var report []GenerationCoverage
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", cmd.Corpus+":"+cmd.OwnerID); err != nil {
			return err
		}
		if err := s.changeGeneration(ctx, tx, cmd); err != nil {
			return err
		}
		var err error
		report, err = coverage(ctx, tx, cmd.OwnerID, cmd.Corpus)
		return err
	})
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, report)
	return nil
}

func (s *Service) changeGeneration(ctx context.Context, tx pgx.Tx, c generationCommand) error {
	if c.Action == "build" {
		var policy agent.ModelPolicy
		var err error
		if c.Profile == "hash" {
			policy, err = agent.GenerationPolicy(ctx, tx, s.box, c.OwnerID, agent.LocalEmbeddingSpace)
		} else {
			policy, err = agent.ResolveModelPolicy(ctx, tx, s.box, c.OwnerID)
		}
		if err != nil || policy.Mode == "off" {
			return errConflict("请先启用可用的检索模型")
		}
		if c.Corpus == "mistakes" && policy.External != nil {
			return errConflict("错题检索仅支持本地模型，请选择本地字面增强")
		}
		id := uuid.NewString()
		if _, err := tx.Exec(ctx, `INSERT INTO search_generations(id,owner_id,corpus,space) VALUES($1,$2,$3,$4)`, id, c.OwnerID, c.Corpus, policy.Space); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO search_route_bindings(owner_id,corpus,building_generation_id) VALUES($1,$2,$3)
 ON CONFLICT(owner_id,corpus) DO UPDATE SET building_generation_id=excluded.building_generation_id
 WHERE search_route_bindings.building_generation_id IS NULL AND search_route_bindings.previous_generation_id IS NULL`, c.OwnerID, c.Corpus, id)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return errConflict("已有回填或回滚代，请先完成或清退")
		}
		return reconcile(ctx, tx, c, id)
	}
	rows, err := coverage(ctx, tx, c.OwnerID, c.Corpus)
	if err != nil {
		return err
	}
	for _, g := range rows {
		if g.ID == "" || g.ID != c.GenerationID {
			continue
		}
		switch c.Action {
		case "reconcile":
			return reconcile(ctx, tx, c, g.ID)
		case "retire":
			if g.Role == "active" {
				return errConflict("不能清退当前读代")
			}
			_, err = tx.Exec(ctx, `UPDATE search_route_bindings SET building_generation_id=nullif(building_generation_id,$3),
 previous_generation_id=nullif(previous_generation_id,$3) WHERE owner_id=$1 AND corpus=$2`, c.OwnerID, c.Corpus, g.ID)
			if err != nil {
				return err
			}
			_, err = tx.Exec(ctx, "DELETE FROM search_generations WHERE id=$1", g.ID)
			return err
		case "activate", "rollback":
			if (c.Action == "activate" && g.Role != "building") || (c.Action == "rollback" && g.Role != "previous") {
				break
			}
			if g.Total != g.Ready {
				return errConflict("索引尚有缺口，请对账补齐后切换")
			}
			if _, err := agent.GenerationPolicy(ctx, tx, s.box, c.OwnerID, g.Space); err != nil {
				return errConflict("该代模型当前不可用")
			}
			_, err = tx.Exec(ctx, `UPDATE search_route_bindings SET active_generation_id=$3,
 previous_generation_id=active_generation_id,building_generation_id=NULL WHERE owner_id=$1 AND corpus=$2`, c.OwnerID, c.Corpus, g.ID)
			return err
		}
	}
	return errConflict("检索代状态已变化，请刷新")
}

func reconcile(ctx context.Context, tx pgx.Tx, c generationCommand, id string) error {
	_, err := tx.Exec(ctx, `SELECT search_refresh(src) FROM search_sources src
 WHERE owner_id=$1 AND kind=$2 AND NOT EXISTS (SELECT 1 FROM search_documents d
 WHERE d.owner_id=$1 AND d.kind=$2 AND d.source_id=src.source_id AND d.part_key='')`, c.OwnerID, c.Corpus)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO search_generation_entries AS e (generation_id,document_id,input_hash)
 SELECT $3,d.id,d.input_hash FROM search_documents d WHERE d.owner_id=$1 AND d.kind=$2
 ON CONFLICT(generation_id,document_id) DO UPDATE SET state='pending',attempts=0,next_retry=now(),
 input_hash=excluded.input_hash,indexed_at=NULL,error_code=NULL
 WHERE e.state='failed' OR (e.state='running' AND e.attempts>=6 AND e.next_retry<=now())
 OR e.input_hash<>excluded.input_hash OR (e.state='ready' AND NOT EXISTS(
 SELECT 1 FROM search_generation_embeddings v WHERE v.generation_id=$3 AND v.document_id=e.document_id AND v.input_hash=e.input_hash))`,
		c.OwnerID, c.Corpus, id)
	return err
}
