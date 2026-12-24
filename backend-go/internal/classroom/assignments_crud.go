package classroom

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

type patchAssignmentPayload struct {
	Title         *string         `json:"title"`
	Description   *string         `json:"description"`
	DueAt         json.RawMessage `json:"dueAt"`
	AllowResubmit *bool           `json:"allowResubmit"`
	Status        *string         `json:"status"`
	ShowAnswers   *bool           `json:"showAnswers"`
}

func parseOptionalNullableID(raw json.RawMessage) (bool, *string, error) {
	if len(raw) == 0 {
		return false, nil, nil
	}
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return true, nil, nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil || !validIDRe.MatchString(s) {
		return false, nil, errBadRequest("数据校验失败")
	}
	return true, &s, nil
}

func validateCreateAssignmentPayload(p createAssignmentPayload) (validatedAssignmentMeta, error) {
	var out validatedAssignmentMeta
	if p.ClassID == nil || p.Title == nil || !validIDRe.MatchString(strings.TrimSpace(*p.ClassID)) {
		return out, errBadRequest("数据校验失败")
	}
	out.ClassID = strings.TrimSpace(*p.ClassID)
	out.Title = strings.TrimSpace(*p.Title)
	if !validateSafeText(out.Title, 1, 200) {
		return out, errBadRequest("数据校验失败")
	}
	if p.Description != nil {
		if !validateSafeText(*p.Description, 0, 4000) {
			return out, errBadRequest("数据校验失败")
		}
		out.Description = *p.Description
	}
	if len(p.DueAt) > 0 && !bytes.Equal(bytes.TrimSpace(p.DueAt), []byte("null")) {
		var ds string
		if err := json.Unmarshal(p.DueAt, &ds); err != nil {
			return out, errBadRequest("数据校验失败")
		}
		tm, err := time.Parse(time.RFC3339Nano, ds)
		if err != nil {
			return out, errBadRequest("数据校验失败")
		}
		u := tm.UTC().Truncate(time.Millisecond)
		out.DueAt = &u
	}
	out.AllowResubmit = true
	if p.AllowResubmit != nil {
		out.AllowResubmit = *p.AllowResubmit
	}
	var err error
	if _, out.PaperID, err = parseOptionalNullableID(p.PaperID); err != nil {
		return out, err
	}
	if _, out.ProviderID, err = parseOptionalNullableID(p.ProviderID); err != nil {
		return out, err
	}
	if out.HasPromptTemplate, out.PromptTemplateID, err = parseOptionalNullableID(p.PromptTemplateID); err != nil {
		return out, err
	}
	out.HighRes = p.HighRes
	out.SolveBeforeGrade = p.SolveBeforeGrade
	if p.RecheckMode != nil {
		if *p.RecheckMode != "off" && *p.RecheckMode != "smart" {
			return out, errBadRequest("数据校验失败")
		}
		out.RecheckMode = p.RecheckMode
	}
	if p.ReferenceText != nil {
		if !validateSafeText(*p.ReferenceText, 0, 100000) {
			return out, errBadRequest("数据校验失败")
		}
		out.ReferenceText = *p.ReferenceText
	}
	if p.Instructions != nil {
		if !validateSafeText(*p.Instructions, 0, 100000) {
			return out, errBadRequest("数据校验失败")
		}
		out.Instructions = *p.Instructions
	}
	if p.ShowAnswers != nil {
		out.ShowAnswers = *p.ShowAnswers
	}
	return out, nil
}

func (s *Service) handlePatchAssignment(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	asgn, err := s.readOwnedAssignment(r.Context(), actor, aid)
	if err != nil {
		return err
	}
	var req patchAssignmentPayload
	if err := s.bridge.DecodeStrictJSON(w, r, defaultJSONBodyLimit, &req); err != nil {
		return err
	}
	hasDueAt := len(req.DueAt) > 0
	if req.Title == nil && req.Description == nil && !hasDueAt && req.AllowResubmit == nil && req.Status == nil && req.ShowAnswers == nil {
		return errBadRequest("数据校验失败")
	}

	var parsedDue *time.Time
	if hasDueAt && !bytes.Equal(bytes.TrimSpace(req.DueAt), []byte("null")) {
		var ds string
		if err := json.Unmarshal(req.DueAt, &ds); err != nil {
			return errBadRequest("数据校验失败")
		}
		tm, err := time.Parse(time.RFC3339Nano, ds)
		if err != nil {
			return errBadRequest("数据校验失败")
		}
		u := tm.UTC().Truncate(time.Millisecond)
		parsedDue = &u
	}
	if req.Title != nil {
		t := strings.TrimSpace(*req.Title)
		if !validateSafeText(t, 1, 200) {
			return errBadRequest("数据校验失败")
		}
		req.Title = &t
	}
	if req.Description != nil && !validateSafeText(*req.Description, 0, 4000) {
		return errBadRequest("数据校验失败")
	}
	if req.Status != nil && *req.Status != "open" && *req.Status != "closed" {
		return errBadRequest("数据校验失败")
	}

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	liveBatch, err := qtx.LockBatchByID(r.Context(), asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	liveAsgn, err := qtx.LockAssignmentByID(r.Context(), asgn.ID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, liveAsgn.OwnerID); err != nil {
		return err
	}

	title := liveAsgn.Title
	if req.Title != nil {
		title = *req.Title
	}
	desc := liveAsgn.Description
	if req.Description != nil {
		desc = *req.Description
	}
	dueAt := liveAsgn.DueAt
	if hasDueAt {
		dueAt = parsedDue
	}
	allowResub := liveAsgn.AllowResubmit
	if req.AllowResubmit != nil {
		allowResub = *req.AllowResubmit
	}
	st := liveAsgn.Status
	if req.Status != nil {
		st = *req.Status
	}

	updated, err := qtx.UpdateAssignment(r.Context(), sqlcgen.UpdateAssignmentParams{
		ID: liveAsgn.ID, Title: title, Description: desc, DueAt: dueAt,
		AllowResubmit: allowResub, Status: st, UpdatedAt: s.now(),
	})
	if err != nil {
		return err
	}
	if req.Title != nil || req.ShowAnswers != nil {
		bTitle := liveBatch.Title
		if req.Title != nil {
			bTitle = *req.Title
		}
		bShow := liveBatch.ShowAnswers
		if req.ShowAnswers != nil {
			bShow = *req.ShowAnswers
		}
		if err := qtx.UpdateBatchTitleAndShowAnswers(r.Context(), sqlcgen.UpdateBatchTitleAndShowAnswersParams{
			ID: liveBatch.ID, Title: bTitle, ShowAnswers: bShow,
		}); err != nil {
			return err
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	detail, err := s.buildAssignmentDetail(r.Context(), updated)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, detail)
	return nil
}

func (s *Service) handleGetAssignmentAttachment(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.Authenticate(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	idx, err := strconv.Atoi(chi.URLParam(r, "index"))
	if err != nil || idx < 0 {
		return errBadRequest("数据校验失败")
	}
	asgn, err := s.q.GetAssignmentByID(r.Context(), aid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if actor.Role == "student" {
		if _, err := s.q.GetMembershipByClassAndStudent(r.Context(), sqlcgen.GetMembershipByClassAndStudentParams{
			ClassID: asgn.ClassID, StudentID: actor.ID,
		}); err != nil {
			if db.IsNotFound(err) {
				return errForbidden("没有权限")
			}
			return err
		}
	} else if err := checkOwner(actor, asgn.OwnerID); err != nil {
		return err
	}
	atts := parseSourceAssets(asgn.Attachments)
	if idx >= len(atts) {
		return errNotFound("记录不存在")
	}
	att := atts[idx]
	if s.store == nil {
		return errNotFound("附件文件不存在")
	}
	data, err := s.store.Get(r.Context(), att.Key, storage.DefaultMaxBytes)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return errNotFound("附件文件不存在")
		}
		return err
	}
	disp := buildContentDisposition("inline", att.Name, "attachment"+cleanASCIIExt(att.Name))
	return serveBinary(w, r, att.Key, att.Mime, "private, no-store", disp, data)
}

func cleanASCIIExt(name string) string {
	rawExt := strings.TrimPrefix(path.Ext(name), ".")
	if rawExt == "" {
		return ""
	}
	var b strings.Builder
	for _, r := range rawExt {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			if b.Len() >= 12 {
				break
			}
		}
	}
	if b.Len() == 0 {
		return ""
	}
	return "." + b.String()
}

func isMultipartRequest(r *http.Request) bool {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return err == nil && strings.EqualFold(mt, "multipart/form-data")
}

func validateGradePromptID(ctx context.Context, q *sqlcgen.Queries, ownerID, tplID string, lock bool) error {
	if tpl, ok := prompts.GetBuiltinTemplate(tplID); ok {
		if tpl.Scope != prompts.ScopeGrade {
			return errBadRequest("所选模板适用于「试卷提取」，与当前场景「批改口径」不匹配")
		}
		return nil
	}
	var row sqlcgen.GetPromptTemplateByIDRow
	var err error
	if lock {
		var l sqlcgen.LockPromptTemplateByIDRow
		l, err = q.LockPromptTemplateByID(ctx, tplID)
		row = sqlcgen.GetPromptTemplateByIDRow(l)
	} else {
		row, err = q.GetPromptTemplateByID(ctx, tplID)
	}
	if err != nil {
		if db.IsNotFound(err) {
			return errBadRequest("指定的 Prompt 模板不存在")
		}
		return err
	}
	if row.OwnerID != ownerID {
		return errForbidden("没有权限")
	}
	if row.Scope != prompts.ScopeGrade {
		return errBadRequest("所选模板适用于「试卷提取」，与当前场景「批改口径」不匹配")
	}
	return nil
}
