package pool

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

type SearchRequest struct {
	Scope          string          `json:"scope"`
	Intent         string          `json:"intent"`
	Q              json.RawMessage `json:"q"`
	Input          json.RawMessage `json:"input"`
	ClassID        string          `json:"classId"`
	PaperID        string          `json:"paperId"`
	ExcludePaperID string          `json:"excludePaperId"`
	Exclude        []string        `json:"exclude"`
	Limit          int             `json:"limit"`
	Offset         int             `json:"offset"`
}
type Occurrence struct {
	PaperID string `json:"paperId"`
	ItemID  string `json:"itemId"`
	No      string `json:"no"`
	Title   string `json:"title"`
}
type SearchHit struct {
	ID          string       `json:"id"`
	StemLatex   string       `json:"stemLatex"`
	Occurrences []Occurrence `json:"occurrences"`
	Evidence    []string     `json:"evidence"`
	Channels    []string     `json:"channels"`
}
type SearchPage struct {
	QueryID  string      `json:"queryId"`
	Scope    string      `json:"scope"`
	Items    []SearchHit `json:"items"`
	Total    int         `json:"total"`
	HasMore  bool        `json:"hasMore"`
	Degraded bool        `json:"degraded"`
	Reason   string      `json:"reason"`
}

type searchPlan struct {
	SearchRequest
	filter                               questionListFilter
	actorID, corpus, seedHash, variantID string
	doc                                  mathDocument
	keyword                              bool
}

// Preserve field presence so q plus an empty or null input cannot pass oneOf.
func (r SearchRequest) parseInput() (map[string]string, error) {
	invalid := errBad("请提供一种检索输入")
	if (r.Q == nil) == (r.Input == nil) {
		return nil, invalid
	}
	if r.Q != nil {
		var q string
		if json.Unmarshal(r.Q, &q) != nil || q == "" {
			return nil, invalid
		}
		return map[string]string{"text": q}, nil
	}
	var input map[string]string
	if json.Unmarshal(r.Input, &input) != nil || len(input) != 1 {
		return nil, invalid
	}
	if input["text"] == "" && input["latex"] == "" && input["questionId"] == "" && input["mistakeId"] == "" {
		return nil, invalid
	}
	return input, nil
}

func (s *Service) handleSearchV2(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireSearchActor(r)
	if err != nil {
		return err
	}
	req := SearchRequest{Limit: 20}
	if err = s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &req); err != nil {
		return err
	}
	if actor.Role == "student" && req.Scope != "ownMistakes" {
		return errForbidden("只能搜索本人的错题")
	}
	if !slices.Contains([]string{"pool", "occurrences", "ownMistakes"}, req.Scope) ||
		!slices.Contains([]string{"find", "original", "duplicate", "variant", "practice"}, req.Intent) ||
		req.Offset < 0 || req.Offset > 10000 || req.Limit < 1 || req.Limit > 100 || len(req.Exclude) > 200 {
		return errBad("搜索参数无效")
	}
	input, err := req.parseInput()
	if err != nil {
		return err
	}
	for _, id := range []string{req.ClassID, req.PaperID, req.ExcludePaperID, input["questionId"], input["mistakeId"]} {
		if id != "" && !validateID(id) {
			return errBad("无效检索目标")
		}
	}
	for _, id := range req.Exclude {
		if !validateID(id) {
			return errBad("无效排除项")
		}
	}
	p := searchPlan{SearchRequest: req, actorID: actor.ID, corpus: "questions",
		filter: questionListFilter{OwnerID: actor.ID, PaperID: req.PaperID, ExcludePaperID: req.ExcludePaperID}}
	if req.Scope == "ownMistakes" {
		if req.PaperID != "" || req.ExcludePaperID != "" || input["questionId"] != "" {
			return errBad("错题范围不支持题库筛选")
		}
		p.corpus = "mistakes"
	}
	if err := s.prepareInput(r.Context(), &p, actor, input); err != nil {
		return err
	}
	page, err := s.searchV2(r.Context(), p)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, page)
	return nil
}

func (s *Service) prepareInput(ctx context.Context, p *searchPlan, actor Actor, input map[string]string) error {
	if p.ClassID != "" {
		var allowed bool
		err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM classes c WHERE c.id=$1 AND
 (c.owner_id=$2 OR EXISTS(SELECT 1 FROM memberships WHERE class_id=c.id AND student_id=$2)))`, p.ClassID, actor.ID).Scan(&allowed)
		if err != nil {
			return err
		}
		if !allowed {
			return errForbidden("班级不可见")
		}
	}
	text := input["text"] + input["latex"]
	if input["questionId"] != "" || input["mistakeId"] != "" {
		id, kind := input["questionId"], "questions"
		if input["mistakeId"] != "" {
			id, kind = input["mistakeId"], "mistakes"
		}
		var topic, qkind, subject string
		err := s.pool.QueryRow(ctx, `SELECT normalized_text,input_hash,coalesce(facets->'topics'->>0,''),
 coalesce(facets->>'kind',''),coalesce(facets->>'subject','') FROM search_documents
 WHERE owner_id=$1 AND kind=$2 AND source_id=$3 AND part_key=''`, actor.ID, kind, id).Scan(&text, &p.seedHash, &topic, &qkind, &subject)
		if errors.Is(err, pgx.ErrNoRows) {
			return errNotFound("题目不可见")
		}
		if err != nil {
			return err
		}
		if p.Intent == "variant" && kind == "questions" {
			if strings.TrimSpace(topic) == "" {
				return errConflict("请先标注主考点")
			}
			p.variantID = id
			p.filter.PrimaryTopic = topic
			p.filter.Kind = qkind
			p.filter.Subject = subject
			p.filter.PoolStatus = "verified"
			p.filter.HideTested = p.ClassID != ""
			p.filter.ClassID = p.ClassID
			text = topic + " " + text
		}
		if p.Intent == "variant" || p.Intent == "duplicate" || p.Intent == "practice" {
			p.Exclude = append(p.Exclude, id)
		}
		text = truncateRunes(text, 2000)
	}
	raw, ok := validSafeTrimmed(text, 1, 4000)
	if !ok {
		return errBad("检索文本无效")
	}
	p.doc = buildMathDocument(raw)
	if p.variantID != "" {
		return s.excludeUnusableFigures(ctx, p)
	}
	return nil
}
