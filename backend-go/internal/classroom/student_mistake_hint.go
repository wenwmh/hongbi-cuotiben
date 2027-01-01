package classroom

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

const (
	studentHintMaxImageBytes = 4 * 1024 * 1024
	defaultStudentHintTO     = 60 * time.Second
)

var (
	hintDataURLRe    = regexp.MustCompile(`(?i)^data:(image/(?:jpeg|png|webp));base64,([\s\S]+)$`)
	directGiveawayRe = regexp.MustCompile(`(?i)(?:标准答案|最终答案|正确答案)\s*(?:是|为|:|：|=)`)
)

// HintAskFunc allows deterministic stubbing of ReActEngine.Run in unit/PG tests.
type HintAskFunc func(ctx context.Context, req agent.RunRequest) (*agent.RunResult, error)

type optInt struct {
	Set   bool
	Value int
}

func (o *optInt) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var v int
	if err := json.Unmarshal(trimmed, &v); err != nil {
		return err
	}
	o.Set = true
	o.Value = v
	return nil
}

// StudentMistakeHintRequest matches POST /api/student/mistakes/{id}/hint request (#123).
type StudentMistakeHintRequest struct {
	Step             optInt    `json:"step"`
	StudentDraft     optString `json:"studentDraft"`
	DraftImageBase64 optString `json:"draftImageBase64"`
	DraftImageMime   optString `json:"draftImageMime"`
}

// StudentMistakeHintResponse matches POST /api/student/mistakes/{id}/hint response (#123).
type StudentMistakeHintResponse struct {
	Hint           string `json:"hint"`
	NextStepHint   string `json:"nextStepHint,omitempty"`
	Step           int    `json:"step"`
	RemainingQuota *int   `json:"remainingQuota,omitempty"`
}

type studentHintModelOut struct {
	Hint         string `json:"hint"`
	NextStepHint string `json:"nextStepHint"`
}

var studentHintSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"hint":         map[string]any{"type": "string", "minLength": 1, "maxLength": 2000},
		"nextStepHint": map[string]any{"type": "string", "maxLength": 300},
	},
	"required": []string{"hint"},
}

func (s *Service) handleStudentMistakeHint(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	mid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}

	var req StudentMistakeHintRequest
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, imageJSONBodyLimit, &req); err != nil {
		return err
	}
	step := 1
	if req.Step.Set {
		if req.Step.Value < 1 || req.Step.Value > 5 {
			return errBadRequest("数据校验失败")
		}
		step = req.Step.Value
	}
	draft := ""
	if req.StudentDraft.Set {
		if !validateSafeText(req.StudentDraft.Value, 0, 4000) {
			return errBadRequest("数据校验失败")
		}
		draft = strings.TrimSpace(req.StudentDraft.Value)
	}

	var draftPages []agent.PageImage
	hasImgData := req.DraftImageBase64.Set && strings.TrimSpace(req.DraftImageBase64.Value) != ""
	hasImgMime := req.DraftImageMime.Set && strings.TrimSpace(req.DraftImageMime.Value) != ""
	if hasImgMime && !hasImgData {
		return errBadRequest("数据校验失败")
	}
	if hasImgData {
		declaredMime := ""
		if hasImgMime {
			declaredMime = strings.ToLower(strings.TrimSpace(req.DraftImageMime.Value))
			if declaredMime != "image/jpeg" && declaredMime != "image/png" && declaredMime != "image/webp" {
				return errBadRequest("草稿图片仅支持 JPEG / PNG / WebP")
			}
		}
		imgB64, outMime, dErr := decodeHintDraftImage(req.DraftImageBase64.Value, declaredMime)
		if dErr != nil {
			return dErr
		}
		draftPages = append(draftPages, agent.PageImage{
			Page:     1,
			Data:     imgB64,
			MimeType: outMime,
			Label:    "学生订正草稿图",
		})
	}

	// 1. Strictly verify ownership & unreturned-exam visibility BEFORE touching AI engines or quotas.
	mLite, err := s.q.GetMistakeLiteByID(r.Context(), mid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if mLite.OwnerID != actor.ID {
		return errForbidden("没有权限")
	}

	hCtx, err := s.loadStudentHintContext(r.Context(), actor.ID, mLite)
	if err != nil {
		return err
	}

	// 2. Resolve teacher helper or shared AI engine BEFORE consuming student daily quota (503 if unavailable).
	modelCfg, billingOwnerID, err := s.resolveStudentHintModelWithBilling(r.Context(), actor.ID, mLite)
	if err != nil {
		return err
	}

	// 3. Enforce per-minute rate limit, per-student in-flight slot, and PG16 persistent daily/global quota (#107).
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}
	if !s.acquireHintSlot(actor.ID) {
		return errTooMany("当前已有启发提示正在生成，请稍候", 3)
	}
	defer s.releaseHintSlot(actor.ID)

	grant, err := CheckAndConsumeStudentAIBudget(r.Context(), s.pool, actor.ID, s.now(), s.currentBudgetConfig())
	if err != nil {
		return err
	}

	// 4. Build zero-answer-context Socratic prompt (hidden standard answers NEVER enter LLM prompt!).
	sysPrompt, userPrompt := buildSocraticStudentHintPrompts(hCtx, step, draft, len(draftPages) > 0)

	opCtx, cancel := context.WithTimeout(r.Context(), defaultStudentHintTO)
	defer cancel()

	validateFn := func(raw any) (any, error) {
		b, mErr := json.Marshal(raw)
		if mErr != nil {
			return nil, mErr
		}
		var out studentHintModelOut
		if uErr := json.Unmarshal(b, &out); uErr != nil {
			return nil, uErr
		}
		out.Hint = strings.TrimSpace(out.Hint)
		out.NextStepHint = strings.TrimSpace(out.NextStepHint)
		if !validateSafeText(out.Hint, 1, 2000) || !validateSafeText(out.NextStepHint, 0, 300) {
			return nil, errors.New("hint length out of bounds")
		}
		if leaksHiddenAnswer(out.Hint+" "+out.NextStepHint, hCtx.secretAnswers) {
			return nil, errors.New("提示内容包含疑似标准答案结论，请改为仅指出切入方向或提问引导，严禁写出最终答案")
		}
		return out, nil
	}

	maxTok := 1024
	if modelCfg.Thinking != "" && modelCfg.Thinking != "off" {
		maxTok = 2048
	}
	var metaRecorded atomic.Bool
	recordMeta := func(meta agent.AIMeta) {
		if meta.InputTokens <= 0 && meta.OutputTokens <= 0 && meta.CostUsd <= 0 {
			return
		}
		metaRecorded.Store(true)
		_ = RecordStudentAIUsage(
			context.Background(),
			s.pool,
			actor.ID,
			s.now(),
			meta.InputTokens+meta.OutputTokens,
			meta.CostUsd,
		)
		s.recordStudentAuxUsage(billingOwnerID, meta)
	}

	runReq := agent.RunRequest{
		Config:          *modelCfg,
		SystemPrompt:    sysPrompt,
		UserPrompt:      userPrompt,
		Pages:           draftPages,
		PageLabelPrefix: "学生订正草稿图",
		ImageDetail:     agent.ImageDetailHigh,
		MaxThinking:     "low",
		OutputSchema:    studentHintSchema,
		MaxTokens:       maxTok,
		MaxTurns:        2,
		Validate:        validateFn,
		OnMeta:          recordMeta,
	}

	runRes, runErr := s.executeStudentHintAsk(opCtx, runReq)
	if !metaRecorded.Load() && runRes != nil {
		recordMeta(runRes.Meta)
	}
	if runErr != nil {
		return mapStudentHintAIError(r.Context(), opCtx, runErr)
	}

	parsed, ok := runRes.Data.(studentHintModelOut)
	if !ok {
		b, _ := json.Marshal(runRes.Data)
		_ = json.Unmarshal(b, &parsed)
	}
	parsed.Hint = strings.TrimSpace(parsed.Hint)
	parsed.NextStepHint = strings.TrimSpace(parsed.NextStepHint)
	if parsed.Hint == "" || leaksHiddenAnswer(parsed.Hint+" "+parsed.NextStepHint, hCtx.secretAnswers) {
		parsed.Hint = fallbackSocraticHint(step)
		parsed.NextStepHint = "请先尝试写出你的第一步列式或思路，我们再继续下一步。"
	}

	rem := grant.RemainingQuota
	s.bridge.WriteJSON(w, http.StatusOK, StudentMistakeHintResponse{
		Hint:           parsed.Hint,
		NextStepHint:   parsed.NextStepHint,
		Step:           step,
		RemainingQuota: &rem,
	})
	return nil
}
