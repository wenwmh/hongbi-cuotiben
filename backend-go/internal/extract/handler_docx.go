package extract

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
)

type parseDocxReq struct {
	Data string `json:"data"`
}

type docxFileUploadReq struct {
	Name string `json:"name"`
	Data string `json:"data"`
}

type importDocxReq struct {
	Title            *string            `json:"title"`
	Subject          string             `json:"subject"`
	Docx             *docxFileUploadReq `json:"docx"`
	AnswerDocx       *docxFileUploadReq `json:"answerDocx"`
	UseAI            *bool              `json:"useAi"`
	PromptTemplateID json.RawMessage    `json:"promptTemplateId"`
}

func (s *Service) handleParseDocx(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.requireTeacher(r)
	if err != nil {
		return err
	}
	if err := s.limitUpload(actor.ID); err != nil {
		return err
	}
	if err := s.limitDocx(actor.ID); err != nil {
		return err
	}
	var req parseDocxReq
	if err := assets.DecodeStrictJSON(w, r, assets.ImageJSONBodyLimit, &req); err != nil {
		return err
	}
	if len(req.Data) < 4 || len(req.Data) > 21_000_000 {
		return assets.ErrBadRequest("数据校验失败")
	}
	raw, err := base64.StdEncoding.DecodeString(req.Data)
	if err != nil {
		return assets.ErrBadRequest("数据校验失败")
	}
	if len(raw) == 0 || len(raw) > DocxMaxBytes {
		return assets.ErrBadRequest("Word 文件不能超过 15 MB")
	}
	release, err := s.acquireDocxSlot(r.Context())
	if err != nil {
		return err
	}
	parsed, err := ParseDocxNative(raw)
	release()
	if err != nil {
		return assets.ErrBadRequest("无法解析该 Word (.docx) 文件，请确认文件完整未加密")
	}
	assets.WriteJSON(w, http.StatusOK, parsed)
	return nil
}

func (s *Service) handleImportDocx(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.requireTeacher(r)
	if err != nil {
		return err
	}
	if err := s.limitUpload(actor.ID); err != nil {
		return err
	}
	if err := s.limitDocx(actor.ID); err != nil {
		return err
	}

	var req importDocxReq
	if err := assets.DecodeStrictJSON(w, r, legacyUploadJSONBodyLimit, &req); err != nil {
		return err
	}
	if req.Docx == nil || strings.TrimSpace(req.Docx.Name) == "" || len(req.Docx.Data) < 4 {
		return assets.ErrBadRequest("数据校验失败")
	}
	if strings.ContainsRune(req.Subject, 0) || len([]rune(req.Subject)) > 200 {
		return assets.ErrBadRequest("数据校验失败")
	}
	docxBuf, err := base64.StdEncoding.DecodeString(req.Docx.Data)
	if err != nil || len(docxBuf) == 0 || len(docxBuf) > DocxMaxBytes {
		return assets.ErrBadRequest("Word (.docx) 文件为空或超过 15 MB 大小限制")
	}
	var ansBuf []byte
	if req.AnswerDocx != nil {
		if strings.TrimSpace(req.AnswerDocx.Name) == "" || len(req.AnswerDocx.Data) < 4 {
			return assets.ErrBadRequest("数据校验失败")
		}
		ansBuf, err = base64.StdEncoding.DecodeString(req.AnswerDocx.Data)
		if err != nil || len(ansBuf) == 0 || len(ansBuf) > DocxMaxBytes {
			return assets.ErrBadRequest("参考答案 Word (.docx) 文件为空或超过 15 MB 大小限制")
		}
	}

	opCtx, cancel := context.WithTimeout(r.Context(), interactiveAITimeout)
	defer cancel()
	if err := assertNotAborted(r.Context(), opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
		return err
	}

	var effectivePromptTemplateID *string
	rawPrompt := bytes.TrimSpace(req.PromptTemplateID)
	if len(rawPrompt) == 0 {
		effectivePromptTemplateID = ResolveDefaultExtractPromptID(opCtx, s.q, actor.ID)
	} else if !bytes.Equal(rawPrompt, []byte("null")) {
		var sv string
		if err := json.Unmarshal(rawPrompt, &sv); err != nil {
			return assets.ErrBadRequest("数据校验失败")
		}
		tid := strings.TrimSpace(sv)
		if tid == "" {
			return assets.ErrBadRequest("数据校验失败")
		}
		if b, ok := prompts.GetBuiltinTemplate(tid); !ok || b.Scope != prompts.ScopeExtractPaper {
			pt, pErr := s.q.GetPromptTemplateByID(opCtx, tid)
			if pErr != nil || pt.OwnerID != actor.ID || pt.Scope != prompts.ScopeExtractPaper {
				return assets.ErrBadRequest("提示词模板不存在或无权限使用")
			}
		}
		effectivePromptTemplateID = &tid
	}

	releaseDocx, err := s.acquireDocxSlot(opCtx)
	if err != nil {
		return err
	}
	extracted, err := ParseDocxNative(docxBuf)
	var ansText string
	var answerHasImages bool
	if err == nil && len(ansBuf) > 0 {
		if ansOut, aerr := ParseDocxNative(ansBuf); aerr != nil {
			releaseDocx()
			return assets.ErrBadRequest("无法解析参考答案 Word (.docx) 文件，请确认文件完整未加密")
		} else {
			ansText = ansOut.Text
			answerHasImages = ansOut.imageReferences > 0
		}
	}
	releaseDocx()
	if err != nil {
		return assets.ErrBadRequest("无法解析该 Word (.docx) 文件，请确认文件完整未加密")
	}
	if strings.TrimSpace(extracted.Text) == "" && len(extracted.Images) == 0 {
		return assets.ErrBadRequest("Word 文件内容为空，未识别到可导入的题目文本")
	}
	if err := assertNotAborted(r.Context(), opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
		return err
	}

	availIDs := make([]string, len(extracted.Images))
	imgByID := make(map[string]DocxExtractedImage, len(extracted.Images))
	for i, img := range extracted.Images {
		availIDs[i] = img.ID
		imgByID[img.ID] = img
	}

	useAI := true
	if req.UseAI != nil {
		useAI = *req.UseAI
	}
	mode := "local"
	var notice *string
	var parsedQs []PreparedDocxQuestion

	if useAI {
		modelCfg, merr := ResolveModelConfig(opCtx, s.q, s.box, actor.ID, "", "paper", true)
		if merr != nil {
			if errors.Is(merr, ErrModelNotConfigured) {
				msg := "当前未配置 AI 引擎，已使用本地规则零 Token 自动拆题"
				notice = &msg
				parsedQs = ParseDocxQuestionsLocally(extracted.Text, ansText, availIDs)
			} else {
				return merr
			}
		} else {
			if err := s.limitAI(actor.ID); err != nil {
				return err
			}
			promptBody := ResolveExtractPromptBody(opCtx, s.pool, actor.ID, req.Subject, effectivePromptTemplateID)
			parsedQs, err = ExtractPaperFromDocxText(opCtx, s.engine, *modelCfg, extracted.Text, ansText, imgByID, promptBody, func(m agent.AIMeta) {
				if s.recordAuxUsage != nil {
					s.recordAuxUsage(actor.ID, m)
				}
			})
			if err != nil {
				if aerr := assertNotAborted(r.Context(), opCtx, "Word (.docx) 导入超时，请重试"); aerr != nil {
					return aerr
				}
				return err
			}
			mode = "ai"
		}
	} else {
		parsedQs = ParseDocxQuestionsLocally(extracted.Text, ansText, availIDs)
	}

	if err := assertNotAborted(r.Context(), opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
		return err
	}
	if len(parsedQs) == 0 {
		return assets.ErrBadRequest("Word 文件未解析出有效题目")
	}
	VerifyDocxQuestionsShiftLeft(opCtx, s.py, parsedQs)

	paperID := uuid.NewString()
	title := strings.TrimSpace(strings.TrimSuffix(strings.TrimSuffix(req.Docx.Name, ".docx"), ".DOCX"))
	if req.Title != nil && strings.TrimSpace(*req.Title) != "" {
		title = strings.TrimSpace(*req.Title)
	}
	if title == "" {
		title = "Word 导入试卷"
	}
	if rTitle := []rune(title); len(rTitle) > 200 {
		title = string(rTitle[:200])
	}

	var writtenKeys []string
	cleanupWritten := func() {
		for _, k := range writtenKeys {
			_ = s.store.Delete(context.Background(), k)
		}
	}

	docxKey := fmt.Sprintf("originals/paper/%s/%s.docx", paperID, uuid.NewString())
	if err := s.store.Put(opCtx, docxKey, docxBuf); err != nil {
		return err
	}
	writtenKeys = append(writtenKeys, docxKey)
	sourceFiles := []figures.SourceFile{{Key: docxKey, Mime: DocxMimeType, Name: req.Docx.Name, Bytes: int64(len(docxBuf))}}
	answerFiles := []figures.SourceFile{}
	if len(ansBuf) > 0 && req.AnswerDocx != nil {
		if err := assertNotAborted(r.Context(), opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
			cleanupWritten()
			return err
		}
		ansKey := fmt.Sprintf("originals/paper/%s/%s.docx", paperID, uuid.NewString())
		if err := s.store.Put(opCtx, ansKey, ansBuf); err != nil {
			cleanupWritten()
			return err
		}
		writtenKeys = append(writtenKeys, ansKey)
		answerFiles = append(answerFiles, figures.SourceFile{Key: ansKey, Mime: DocxMimeType, Name: req.AnswerDocx.Name, Bytes: int64(len(ansBuf))})
	}

	// Persist ONLY embedded images actually referenced by extracted questions.
	figKeyByImgID := make(map[string]string)
	for _, pq := range parsedQs {
		if err := assertNotAborted(r.Context(), opCtx, "Word (.docx) 导入超时，请重试"); err != nil {
			cleanupWritten()
			return err
		}
		if pq.FigureImageID == "" {
			continue
		}
		if _, done := figKeyByImgID[pq.FigureImageID]; done {
			continue
		}
		img, ok := imgByID[pq.FigureImageID]
		if !ok {
			continue
		}
		imgBytes, derr := base64.StdEncoding.DecodeString(img.Data)
		if derr != nil || len(imgBytes) == 0 {
			continue
		}
		ext := assets.DefaultExtForMime(img.Mime)
		// Legacy docx-* keys were auto-verified without a visual review.
		figKey := fmt.Sprintf("papers/%s/figures/word-%s-%s.%s", paperID, safeKeySeg(img.ID), uuid.NewString(), ext)
		if err := s.store.Put(opCtx, figKey, imgBytes); err != nil {
			cleanupWritten()
			return err
		}
		writtenKeys = append(writtenKeys, figKey)
		figKeyByImgID[pq.FigureImageID] = figKey
	}

	// A dropped relationship or an unassigned answer image has no reliable
	// position after splitting. Preserve separate questions for review.
	if answerHasImages || !extracted.allImagesAssigned(parsedQs) {
		for i := range parsedQs {
			parsedQs[i].figureUnknown = true
		}
	}
	savedPaper, savedPQs, fullLatex, err := s.persistDocxPaperTx(r.Context(), opCtx, actor.ID, paperID, title, strings.TrimSpace(req.Subject), effectivePromptTemplateID, sourceFiles, answerFiles, parsedQs, figKeyByImgID)
	if err != nil {
		cleanupWritten()
		return err
	}

	unknown := 0
	for _, q := range parsedQs {
		if q.figureUnknown || q.cleanIllustration {
			unknown++
		}
	}
	if unknown > 0 {
		msg := fmt.Sprintf("%d 道题的配图待审核，请核对插图或重绘数理图。", unknown)
		if notice != nil {
			msg = *notice + " " + msg
		}
		notice = &msg
	}
	assets.WriteJSON(w, http.StatusCreated, map[string]any{
		"paper":     toPaperView(savedPaper, fullLatex),
		"questions": savedPQs,
		"stats": map[string]any{
			"questionCount":            len(savedPQs),
			"mathCount":                extracted.Stats.MathCount,
			"imageCount":               len(figKeyByImgID),
			"skippedUnsupportedImages": extracted.Stats.SkippedUnsupportedImages,
			"mode":                     mode,
			"notice":                   notice,
		},
	})
	return nil
}
