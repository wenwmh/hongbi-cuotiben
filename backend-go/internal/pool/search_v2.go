package pool

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

type SearchRequest struct {
	Scope  string `json:"scope"`
	Intent string `json:"intent"`
	Q      string `json:"q"`
	Input  struct {
		Text       string `json:"text"`
		Latex      string `json:"latex"`
		QuestionID string `json:"questionId"`
		MistakeID  string `json:"mistakeId"`
	} `json:"input"`
	ClassID        string   `json:"classId"`
	PaperID        string   `json:"paperId"`
	ExcludePaperID string   `json:"excludePaperId"`
	Exclude        []string `json:"exclude"`
	Limit          int      `json:"limit"`
	Offset         int      `json:"offset"`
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
	filter                    questionListFilter
	actorID, corpus, seedHash string
	doc                       mathDocument
	keyword                   bool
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
	for _, id := range []string{req.ClassID, req.PaperID, req.ExcludePaperID, req.Input.QuestionID, req.Input.MistakeID} {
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
		if req.PaperID != "" || req.ExcludePaperID != "" || req.Input.QuestionID != "" {
			return errBad("错题范围不支持题库筛选")
		}
		p.corpus = "mistakes"
	}
	if err := s.prepareInput(r.Context(), &p, actor); err != nil {
		return err
	}
	page, err := s.searchV2(r.Context(), p)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, page)
	return nil
}

func (s *Service) prepareInput(ctx context.Context, p *searchPlan, actor Actor) error {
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
	input := p.Input
	count := 0
	for _, field := range []string{p.Q, input.Text, input.Latex, input.QuestionID, input.MistakeID} {
		if field != "" {
			count++
		}
	}
	if count != 1 {
		return errBad("请提供一种检索输入")
	}
	text := p.Q + input.Text + input.Latex
	if input.QuestionID != "" || input.MistakeID != "" {
		id, kind := input.QuestionID, "questions"
		if input.MistakeID != "" {
			id, kind = input.MistakeID, "mistakes"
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
	return nil
}
