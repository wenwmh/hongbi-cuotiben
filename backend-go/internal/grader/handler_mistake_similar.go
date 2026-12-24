package grader

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

type similarGenOut struct {
	StemLatex     string `json:"stemLatex"`
	AnswerLatex   string `json:"answerLatex"`
	AnalysisLatex string `json:"analysisLatex"`
}

type similarEntry struct {
	CreatedAt     string `json:"createdAt"`
	StemLatex     string `json:"stemLatex"`
	AnswerLatex   string `json:"answerLatex"`
	AnalysisLatex string `json:"analysisLatex"`
}

var similarModelSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"stemLatex":     map[string]any{"type": "string", "minLength": 1, "maxLength": 24000},
		"answerLatex":   map[string]any{"type": "string", "maxLength": 12000},
		"analysisLatex": map[string]any{"type": "string", "maxLength": 12000},
	},
	"required": []string{"stemLatex", "answerLatex", "analysisLatex"},
}

// Route #8: POST /api/mistakes/{id}/similar
func (s *Service) handleMistakeSimilar(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id, err := validateIDParam(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	mRow, err := s.q.GetMistakeByID(r.Context(), id)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, mRow.OwnerID); err != nil {
		return err
	}

	modelCfg, err := ResolveModelConfig(r.Context(), s.q, s.box, mRow.OwnerID, "", "helper", true)
	if err != nil {
		return s.mapAIError(r.Context(), r.Context(), err, "AI 生成变式题超时，请稍后重试")
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}

	clipped := mRow.StemLatex
	if rs := []rune(clipped); len(rs) > 8000 {
		clipped = string(rs[:8000])
	}
	stemJSON, _ := MarshalJSONNoEscape(clipped)

	opCtx, cancel := context.WithTimeout(r.Context(), s.checkTimeout)
	defer cancel()
	runRes, err := runAsk(opCtx, s.askOverride, s.engine, agent.RunRequest{
		Config:       *modelCfg,
		SystemPrompt: "生成一题考查相同知识点的变式练习，不照抄原题。以下是原题数据：" + string(stemJSON),
		OutputSchema: similarModelSchema,
		MaxThinking:  "medium",
		MaxTokens:    4096,
		MaxTurns:     3,
		Validate:     validateSimilarOutAny,
		OnMeta: func(meta agent.AIMeta) {
			s.bridge.RecordAuxUsage(mRow.OwnerID, meta)
		},
	})
	if err != nil {
		return s.mapAIError(r.Context(), opCtx, err, "AI 生成变式题超时，请稍后重试")
	}
	gen, ok := runRes.Data.(similarGenOut)
	if !ok {
		b, _ := json.Marshal(runRes.Data)
		var pErr error
		gen, pErr = parseSimilarOut(b)
		if pErr != nil {
			return errBadGateway("AI 未返回有效的变式题，请重试")
		}
	}
	entry := similarEntry{
		CreatedAt:     FormatISOTime(s.now()),
		StemLatex:     gen.StemLatex,
		AnswerLatex:   gen.AnswerLatex,
		AnalysisLatex: gen.AnalysisLatex,
	}

	if err := s.withTx(r.Context(), func(_ pgx.Tx, qtx *sqlcgen.Queries) error {
		live, err := qtx.LockMistakeByID(r.Context(), mRow.ID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		var list []json.RawMessage
		if len(live.SimilarItems) > 0 {
			_ = json.Unmarshal(live.SimilarItems, &list)
		}
		entryB, err := MarshalJSONNoEscape(entry)
		if err != nil {
			return err
		}
		list = append(list, json.RawMessage(entryB))
		allB, err := MarshalJSONNoEscape(list)
		if err != nil {
			return err
		}
		return qtx.UpdateMistakeSimilarItems(r.Context(), sqlcgen.UpdateMistakeSimilarItemsParams{
			ID: live.ID, SimilarItems: allB, UpdatedAt: NextMonotonicTime(live.UpdatedAt),
		})
	}); err != nil {
		return err
	}

	s.bridge.WriteJSON(w, http.StatusOK, entry)
	return nil
}

func validateSimilarOutAny(raw any) (any, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	return parseSimilarOut(b)
}

func parseSimilarOut(raw []byte) (similarGenOut, error) {
	var out similarGenOut
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, err
	}
	if strings.TrimSpace(out.StemLatex) == "" || len([]rune(out.StemLatex)) > 24000 ||
		len([]rune(out.AnswerLatex)) > 12000 || len([]rune(out.AnalysisLatex)) > 12000 {
		return out, fmt.Errorf("invalid similar output")
	}
	return out, nil
}
