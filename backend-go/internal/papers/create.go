package papers

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"mime"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
)

type uploadFileJSON struct {
	Name string `json:"name"`
	Mime string `json:"mime"`
	Data string `json:"data"`
}

type createPaperMeta struct {
	Title            string          `json:"title"`
	Subject          string          `json:"subject"`
	PromptTemplateID json.RawMessage `json:"promptTemplateId"`
}

type createPaperJSONRequest struct {
	Title            string           `json:"title"`
	Subject          string           `json:"subject"`
	PromptTemplateID json.RawMessage  `json:"promptTemplateId"`
	SourceFiles      []uploadFileJSON `json:"sourceFiles"`
	AnswerFiles      []uploadFileJSON `json:"answerFiles"`
}

func (s *Service) handleCreatePaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	if s.store == nil {
		return errConflict("存储服务未配置")
	}

	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	pid := uuid.NewString()
	var title, subject string
	var hasPrompt bool
	var promptVal *string
	var srcAssets, ansAssets []SourceAsset

	if strings.EqualFold(mediaType, "multipart/form-data") {
		if err := s.bridge.CheckAILimit(actor.ID); err != nil {
			return err
		}
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		upRes, err := assets.StreamMultipartUpload(w, r, s.store, assets.StreamUploadOptions{
			StoragePrefix: "originals/paper/" + pid,
			AllowedFields: map[string]bool{"sourceFiles": true, "answerFiles": true},
			MaxFiles:      assets.MaxUploadFiles,
			MaxTotalBytes: assets.MaxTotalUploadBytes,
		})
		if err != nil {
			return mapAssetsErr(err)
		}
		cleanupUp := func() {
			for _, f := range upRes.Files {
				_ = s.store.Delete(context.Background(), f.Key)
			}
		}
		for _, f := range upRes.Files {
			sa := SourceAsset{Key: f.Key, Mime: f.Mime, Name: f.Name, Bytes: f.Bytes}
			if f.Field == "answerFiles" {
				ansAssets = append(ansAssets, sa)
			} else {
				srcAssets = append(srcAssets, sa)
			}
		}
		if len(srcAssets) == 0 {
			cleanupUp()
			return errBadRequest("请至少上传 1 个有效文件")
		}
		meta, err := parseMultipartPaperMeta(upRes.Fields)
		if err != nil {
			cleanupUp()
			return err
		}
		title, subject, hasPrompt, promptVal, err = validateCreateMeta(meta.Title, meta.Subject, meta.PromptTemplateID)
		if err != nil {
			cleanupUp()
			return err
		}
	} else {
		var req createPaperJSONRequest
		if err := s.bridge.DecodeStrictJSON(w, r, legacyUploadJSONBodyLimit, &req); err != nil {
			return err
		}
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		title, subject, hasPrompt, promptVal, err = validateCreateMeta(req.Title, req.Subject, req.PromptTemplateID)
		if err != nil {
			return err
		}
		if len(req.SourceFiles) == 0 || len(req.SourceFiles)+len(req.AnswerFiles) > assets.MaxUploadFiles {
			return errBadRequest("上传文件数量无效")
		}
		srcAssets, ansAssets, err = s.persistJSONUploads(r.Context(), pid, req.SourceFiles, req.AnswerFiles)
		if err != nil {
			return err
		}
	}

	allFiles := append(append([]SourceAsset(nil), srcAssets...), ansAssets...)
	cleanupAll := func() {
		for _, f := range allFiles {
			_ = s.store.Delete(context.Background(), f.Key)
		}
	}

	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		cleanupAll()
		return err
	}

	if !hasPrompt {
		defPrompt := s.loadDefaultExtractPromptID(r.Context(), actor.ID)
		if defPrompt != "" {
			promptVal = &defPrompt
		}
	}

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		cleanupAll()
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	if promptVal != nil {
		if err := validatePromptTemplateTx(r.Context(), qtx, actor.ID, *promptVal); err != nil {
			cleanupAll()
			return err
		}
	}

	at := s.now()
	if srcAssets == nil {
		srcAssets = []SourceAsset{}
	}
	if ansAssets == nil {
		ansAssets = []SourceAsset{}
	}
	saved, err := qtx.InsertPaper(r.Context(), sqlcgen.InsertPaperParams{
		ID:               pid,
		OwnerID:          actor.ID,
		Title:            title,
		Subject:          subject,
		SourceFiles:      mustJSON(srcAssets),
		AnswerFiles:      mustJSON(ansAssets),
		PageCount:        0,
		Status:           "queued",
		ProgressText:     "",
		Error:            nil,
		PromptTemplateID: promptVal,
		SourceKind:       "library",
		CreatedAt:        at,
		UpdatedAt:        at,
	})
	if err != nil {
		cleanupAll()
		return err
	}
	runID := uuid.NewString()
	if _, err := tx.Exec(r.Context(), `UPDATE papers SET extract_run_id = $2, extract_token = NULL WHERE id = $1`, saved.ID, runID); err != nil {
		cleanupAll()
		return err
	}
	if err := s.enqueueExtractPaperTx(r.Context(), tx, saved.ID, saved.OwnerID, runID); err != nil {
		cleanupAll()
		return err
	}
	if err := publishPaperEventTx(r.Context(), tx, saved); err != nil {
		cleanupAll()
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		cleanupAll()
		return err
	}
	s.bridge.WriteJSON(w, http.StatusCreated, toPaperView(saved))
	return nil
}

func parseMultipartPaperMeta(fields map[string]string) (createPaperMeta, error) {
	var meta createPaperMeta
	if raw, ok := fields["metadata"]; ok {
		if err := json.Unmarshal([]byte(raw), &meta); err != nil {
			return meta, errBadRequest("表单元数据 JSON 格式无效")
		}
		return meta, nil
	}
	meta.Title = fields["title"]
	meta.Subject = fields["subject"]
	if pt, ok := fields["promptTemplateId"]; ok {
		if pt == "" || pt == "null" {
			meta.PromptTemplateID = json.RawMessage("null")
		} else {
			meta.PromptTemplateID = mustJSON(pt)
		}
	}
	return meta, nil
}

func validateCreateMeta(rawTitle, rawSubject string, rawPrompt json.RawMessage) (string, string, bool, *string, error) {
	title := strings.TrimSpace(rawTitle)
	if title == "" || len([]rune(title)) > 200 || strings.ContainsRune(title, 0) {
		return "", "", false, nil, errBadRequest("数据校验失败")
	}
	if len([]rune(rawSubject)) > 200 || strings.ContainsRune(rawSubject, 0) {
		return "", "", false, nil, errBadRequest("数据校验失败")
	}
	hasPrompt := len(rawPrompt) > 0
	var promptVal *string
	if hasPrompt {
		t := strings.TrimSpace(string(rawPrompt))
		if t != "null" {
			var sv string
			if err := json.Unmarshal(rawPrompt, &sv); err != nil || !validIDRe.MatchString(sv) {
				return "", "", false, nil, errBadRequest("数据校验失败")
			}
			promptVal = &sv
		}
	}
	return title, strings.TrimSpace(rawSubject), hasPrompt, promptVal, nil
}

func (s *Service) persistJSONUploads(ctx context.Context, pid string, srcs, anss []uploadFileJSON) ([]SourceAsset, []SourceAsset, error) {
	all := append(append([]uploadFileJSON(nil), srcs...), anss...)
	var saved []SourceAsset
	var totalBytes int64
	cleanup := func() {
		for _, f := range saved {
			_ = s.store.Delete(context.Background(), f.Key)
		}
	}
	for i, f := range all {
		raw, err := base64.StdEncoding.DecodeString(strings.ReplaceAll(f.Data, "\n", ""))
		if err != nil || len(raw) == 0 {
			cleanup()
			return nil, nil, errBadRequest("上传文件内容无效")
		}
		totalBytes += int64(len(raw))
		if int64(len(raw)) > 20*1024*1024 || totalBytes > 32*1024*1024 {
			cleanup()
			return nil, nil, errBadRequest("上传超出单文件或整卷大小上限")
		}
		detMime, trimmed, ok := assets.SniffAllowedUpload(raw)
		if !ok {
			cleanup()
			return nil, nil, errBadRequest("不支持的文件格式，仅支持 PDF / PNG / JPEG / WebP / HEIC")
		}
		if (f.Mime == "application/pdf") != (detMime == "application/pdf") {
			cleanup()
			return nil, nil, errBadRequest("文件内容与 MIME 不匹配")
		}
		key := fmt.Sprintf("originals/paper/%s/%s", pid, uuid.NewString())
		if err := s.store.Put(ctx, key, trimmed); err != nil {
			cleanup()
			return nil, nil, err
		}
		saved = append(saved, SourceAsset{
			Key:   key,
			Mime:  detMime,
			Name:  assets.SanitizeFilename(f.Name, detMime, i+1),
			Bytes: int64(len(trimmed)),
		})
	}
	return saved[:len(srcs)], saved[len(srcs):], nil
}

func (s *Service) loadDefaultExtractPromptID(ctx context.Context, userID string) string {
	u, err := s.q.GetUserPrefsByID(ctx, userID)
	if err != nil || len(u.Prefs) == 0 {
		return ""
	}
	var p struct {
		DefaultExtractPromptID string `json:"defaultExtractPromptId"`
	}
	if json.Unmarshal(u.Prefs, &p) == nil && p.DefaultExtractPromptID != "" {
		if prompts.IsBuiltinID(p.DefaultExtractPromptID) {
			return p.DefaultExtractPromptID
		}
		if tpl, err := s.q.GetPromptTemplateByID(ctx, p.DefaultExtractPromptID); err == nil && tpl.OwnerID == userID && tpl.Scope == prompts.ScopeExtractPaper {
			return p.DefaultExtractPromptID
		}
	}
	return ""
}

func mapAssetsErr(err error) error {
	if se, ok := assets.IsStatusError(err); ok {
		return &StatusError{Status: se.Status, Message: se.Message, RetryAfterSec: se.RetryAfterSec}
	}
	return err
}
