package grader

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
)

type imageSearchModelOut struct {
	QueryText string `json:"queryText"`
	Summary   string `json:"summary"`
}

var imageSearchModelSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"queryText": map[string]any{"type": "string", "minLength": 1, "maxLength": 600},
		"summary":   map[string]any{"type": "string", "minLength": 1, "maxLength": 200},
	},
	"required": []string{"queryText", "summary"},
}

func (s *Service) searchMistakesByImageCore(
	ctx context.Context,
	actorID, ownerID string,
	isStudent bool,
	filter MistakeSearchFilter,
	imageData string,
	limit int,
	allowFallback bool,
) (string, string, []scoredMistakeRow, error) {
	if err := s.bridge.TakeUploadLimit(actorID); err != nil {
		return "", "", nil, err
	}
	rawBuf, err := decodeBase64Strict(imageData)
	if err != nil || len(rawBuf) < 12 || len(rawBuf) > CorrectionImageMaxBytes {
		return "", "", nil, errBadRequest("图片大小无效，单张不能超过 8 MB")
	}
	if detectAllowedRasterMime(rawBuf) == "" {
		return "", "", nil, errBadRequest("图片文件格式无效，仅支持 JPEG / PNG / WebP")
	}
	normB64, err := normalizeVisionImageJPEG(rawBuf, 1280, 82)
	if err != nil {
		return "", "", nil, errBadRequest("图片文件已损坏或无法解析，请重新拍摄或上传清晰图片")
	}

	var modelCfg *agent.ModelConfig
	billingOwnerID := actorID
	if isStudent {
		modelCfg, billingOwnerID, err = s.resolveStudentModelConfigWithBilling(ctx, actorID, nil)
	} else {
		modelCfg, err = ResolveModelConfig(ctx, s.q, s.box, actorID, "", "helper", allowFallback)
	}
	if err != nil {
		return "", "", nil, s.mapAIError(ctx, ctx, err, "拍照识别超时，请重试")
	}
	if err := s.bridge.TakeAILimit(actorID); err != nil {
		return "", "", nil, err
	}
	if isStudent {
		if err := s.enforceStudentAIBudgetIfNeeded(ctx, actorID); err != nil {
			return "", "", nil, err
		}
	}

	system := strings.Join([]string{
		"你是数学错题本的拍照搜题助手。请仔细识别图片中的数学题目，提炼出适合在错题本中搜索同类题目的核心检索词与简要概括。",
		"输出要求：",
		"- queryText：包含核心题干关键词、关键数学式子与知识点名称（如「二次函数 抛物线 顶点坐标 y=x^2-2x+3」），60~260 字以内，便于语义与关键词双通道匹配。",
		"- summary：一句精炼中文概括题目考点或题干大意（15~60 字），用于页面展示。",
	}, "\n")

	var metaRecorded atomic.Bool
	recordMeta := func(m agent.AIMeta) {
		metaRecorded.Store(true)
		if isStudent {
			s.recordStudentAIUsageWithBilling(actorID, billingOwnerID, m)
		} else {
			s.bridge.RecordAuxUsage(actorID, m)
		}
	}
	runRes, err := runAsk(ctx, s.askOverride, s.engine, agent.RunRequest{
		Config:          *modelCfg,
		SystemPrompt:    system,
		UserPrompt:      "请识别附图中的题目内容，并提取 queryText 和 summary。",
		Pages:           []agent.PageImage{{Page: 1, Data: normB64, MimeType: "image/jpeg", Label: "拍照搜题图片"}},
		PageLabelPrefix: "拍照搜题图片",
		ImageDetail:     agent.ImageDetailHigh,
		MaxThinking:     "low",
		OutputSchema:    imageSearchModelSchema,
		MaxTokens:       1024,
		MaxTurns:        3,
		Validate:        validateImageSearchOutAny,
		OnMeta:          recordMeta,
	})
	if !metaRecorded.Load() && runRes != nil {
		recordMeta(runRes.Meta)
	}
	if err != nil {
		return "", "", nil, err
	}
	out, ok := runRes.Data.(imageSearchModelOut)
	if !ok {
		b, _ := json.Marshal(runRes.Data)
		var pErr error
		out, pErr = parseImageSearchOut(b)
		if pErr != nil {
			return "", "", nil, errBadGateway("未能清晰识别图片中的题目，请重新拍照或对准单道题目")
		}
	}

	filter.OwnerID = ownerID
	scored, err := s.searchMistakesScored(ctx, actorID, true, filter, out.QueryText, "hybrid", limit)
	if err != nil {
		return "", "", nil, err
	}
	if len(scored) == 0 {
		scored, err = s.searchMistakesScored(ctx, actorID, true, filter, out.QueryText, "keyword", limit)
		if err != nil {
			return "", "", nil, err
		}
	}
	for i := range scored {
		scored[i].matchMeta.Channels = uniqueStrings(append(scored[i].matchMeta.Channels, "image"))
	}
	return out.QueryText, out.Summary, scored, nil
}

func validateImageSearchOutAny(raw any) (any, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	return parseImageSearchOut(b)
}

func parseImageSearchOut(raw []byte) (imageSearchModelOut, error) {
	var out imageSearchModelOut
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, err
	}
	if strings.ContainsRune(out.QueryText, 0) || strings.ContainsRune(out.Summary, 0) {
		return out, fmt.Errorf("nul byte not allowed")
	}
	out.QueryText = strings.TrimSpace(out.QueryText)
	out.Summary = strings.TrimSpace(out.Summary)
	if out.QueryText == "" || len([]rune(out.QueryText)) > 600 {
		return out, fmt.Errorf("invalid queryText")
	}
	if out.Summary == "" || len([]rune(out.Summary)) > 200 {
		return out, fmt.Errorf("invalid summary")
	}
	return out, nil
}

func (s *Service) rerankMistakes(
	ctx context.Context,
	ownerID, query string,
	cands []extract.RerankItem,
	limit int,
) ([]string, error) {
	if s.askOverride != nil {
		cfg, err := ResolveModelConfig(ctx, s.q, s.box, ownerID, "", "helper", true)
		if err != nil {
			return nil, err
		}
		res, err := runAsk(ctx, s.askOverride, s.engine, agent.RunRequest{
			Config: *cfg, SystemPrompt: "rerank mistakes", UserPrompt: query, MaxTokens: 1024, MaxTurns: 2,
			OnMeta: func(m agent.AIMeta) { s.bridge.RecordAuxUsage(ownerID, m) },
		})
		if err != nil {
			return nil, err
		}
		b, _ := json.Marshal(res.Data)
		var out struct {
			IDs []string `json:"ids"`
		}
		if err := json.Unmarshal(b, &out); err != nil {
			return nil, err
		}
		if len(out.IDs) > limit {
			return out.IDs[:limit], nil
		}
		return out.IDs, nil
	}
	return extract.ResolveAndRerank(ctx, s.pool, s.box, s.engine, ownerID, query, cands, limit, func(m agent.AIMeta) {
		s.bridge.RecordAuxUsage(ownerID, m)
	})
}
