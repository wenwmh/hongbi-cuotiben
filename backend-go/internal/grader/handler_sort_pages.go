package grader

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

type sortPagesRequest struct {
	Pages []struct {
		Index int    `json:"index"`
		Name  string `json:"name"`
		Mime  string `json:"mime"`
		Data  string `json:"data"`
	} `json:"pages"`
}

type sortPageEntry struct {
	Index          int     `json:"index"`
	SuggestedOrder int     `json:"suggestedOrder"`
	PageLabel      string  `json:"pageLabel"`
	QuestionRange  string  `json:"questionRange"`
	RotationDeg    int     `json:"rotationDeg"`
	Confidence     float64 `json:"confidence"`
	Reason         string  `json:"reason"`
}

type sortPagesResponse struct {
	Order []int           `json:"order"`
	Pages []sortPageEntry `json:"pages"`
	Note  string          `json:"note"`
}

// Route #1: POST /api/tools/sort-pages
func (s *Service) handleSortPages(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req sortPagesRequest
	if err := s.bridge.DecodeStrictJSON(w, r, LegacyUploadJSONBodyLimit, &req); err != nil {
		return err
	}
	if len(req.Pages) < 2 || len(req.Pages) > 20 {
		return errBadRequest("数据校验失败")
	}

	items := make([]sortablePageItem, 0, len(req.Pages))
	seenIdx := make(map[int]bool, len(req.Pages))
	for i := range req.Pages {
		p := &req.Pages[i]
		if p.Index < 0 || seenIdx[p.Index] || strings.TrimSpace(p.Name) == "" || len([]rune(p.Name)) > 200 {
			return errBadRequest("数据校验失败")
		}
		seenIdx[p.Index] = true
		if p.Mime != "image/jpeg" && p.Mime != "image/png" && p.Mime != "image/webp" {
			return errBadRequest("排页图片格式无效，仅支持 JPEG / PNG / WebP")
		}
		if len(p.Data) < 4 || len(p.Data) > 4_000_000 {
			return errBadRequest("排页图片格式无效或超出单张大小上限")
		}
		buf, err := decodeBase64Strict(p.Data)
		p.Data = "" // release raw base64 immediately to cap peak RAM on large batches
		if err != nil || len(buf) < 12 || len(buf) > 3_000_000 {
			return errBadRequest("排页图片格式无效或超出单张大小上限")
		}
		if detectAllowedRasterMime(buf) == "" {
			return errBadRequest("排页图片格式无效，仅支持 JPEG / PNG / WebP")
		}
		normB64, err := normalizeVisionImageJPEG(buf, 768, 75)
		if err != nil {
			return errBadRequest("排页图片文件已损坏或无法解析")
		}
		items = append(items, sortablePageItem{Index: p.Index, Name: p.Name, Data: normB64})
	}

	modelCfg, err := ResolveModelConfig(r.Context(), s.q, s.box, actor.ID, "", "helper", true)
	if err != nil {
		return s.mapAIError(r.Context(), r.Context(), err, "排页识别超时，请重试")
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}

	opCtx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	parsed, err := askSortPagesModel(opCtx, s.engine, s.askOverride, *modelCfg, items,
		func(meta agent.AIMeta) {
			s.bridge.RecordAuxUsage(actor.ID, meta)
		})
	if err != nil {
		return s.mapAIError(r.Context(), opCtx, err, "排页识别超时，请重试")
	}
	s.bridge.WriteJSON(w, http.StatusOK, finalizeSortPagesResponse(items, parsed))
	return nil
}
