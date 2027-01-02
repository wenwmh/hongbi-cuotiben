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
	Title         optString       `json:"title"`
	Description   optString       `json:"description"`
	DueAt         json.RawMessage `json:"dueAt"`
	AllowLate     optBool         `json:"allowLate"`
	AllowResubmit optBool         `json:"allowResubmit"`
	Status        optString       `json:"status"`
	ShowAnswers   optBool         `json:"showAnswers"`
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
	out.AssessmentDate = p.AssessmentDate
	if p.AssessmentDate != nil {
		if d, err := time.Parse(time.DateOnly, *p.AssessmentDate); err != nil || d.Year() == 0 {
			return out, errBadRequest("无效测评日期")
		}
	}
	if p.AssessmentSource != nil {
		switch *p.AssessmentSource {
		case "homework", "exit_ticket", "exam":
			srcCopy := *p.AssessmentSource
			out.AssessmentSource = &srcCopy
		default:
			return out, errBadRequest("无效测评来源")
		}
	}
	if !p.ClassID.Set || !p.Title.Set || !validIDRe.MatchString(strings.TrimSpace(p.ClassID.Value)) {
		return out, errBadRequest("数据校验失败")
	}
	out.ClassID = strings.TrimSpace(p.ClassID.Value)
	out.Title = strings.TrimSpace(p.Title.Value)
	if !validateSafeText(out.Title, 1, 200) {
		return out, errBadRequest("数据校验失败")
	}
	if p.Description.Set {
		if !validateSafeText(p.Description.Value, 0, 4000) {
			return out, errBadRequest("数据校验失败")
		}
		out.Description = p.Description.Value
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
	out.AllowLate = true
	if p.AllowLate.Set {
		out.AllowLate = p.AllowLate.Value
	}
	out.AllowResubmit = true
	if p.AllowResubmit.Set {
		out.AllowResubmit = p.AllowResubmit.Value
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
	out.IncludePaperQuestions = p.IncludePaperQuestions.Value
	out.HighRes = p.HighRes.Ptr()
	out.SolveBeforeGrade = p.SolveBeforeGrade.Ptr()
	if p.RecheckMode.Set {
		if p.RecheckMode.Value != "off" && p.RecheckMode.Value != "smart" {
			return out, errBadRequest("数据校验失败")
		}
		out.RecheckMode = p.RecheckMode.Ptr()
	}
	if p.ReferenceText.Set {
		if !validateSafeText(p.ReferenceText.Value, 0, 100000) {
			return out, errBadRequest("数据校验失败")
		}
		out.ReferenceText = p.ReferenceText.Value
	}
	if p.Instructions.Set {
		if !validateSafeText(p.Instructions.Value, 0, 100000) {
			return out, errBadRequest("数据校验失败")
		}
		out.Instructions = p.Instructions.Value
	}
	if p.ShowAnswers.Set {
		out.ShowAnswers = p.ShowAnswers.Value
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
	if !req.Title.Set && !req.Description.Set && !hasDueAt && !req.AllowLate.Set && !req.AllowResubmit.Set && !req.Status.Set && !req.ShowAnswers.Set {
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
	if req.Title.Set {
		t := strings.TrimSpace(req.Title.Value)
		if !validateSafeText(t, 1, 200) {
			return errBadRequest("数据校验失败")
		}
		req.Title.Value = t
	}
	if req.Description.Set && !validateSafeText(req.Description.Value, 0, 4000) {
		return errBadRequest("数据校验失败")
	}
	if req.Status.Set && req.Status.Value != "open" && req.Status.Value != "closed" {
		return errBadRequest("数据校验失败")
	}

	var embedByStu map[string]studentEmbedDecision
	var defEmbed studentEmbedDecision
	if req.ShowAnswers.Set {
		var returnedStuIDs []string
		if preAs, pErr := s.q.ListAssignmentSubmissionsByAssignment(r.Context(), asgn.ID); pErr == nil {
			for _, row := range preAs {
				if row.State == "returned" {
					returnedStuIDs = append(returnedStuIDs, row.StudentID)
				}
			}
		}
		var eErr error
		embedByStu, defEmbed, eErr = s.precomputeStudentAutoLocalEmbed(r.Context(), uniqueStrings(returnedStuIDs))
		if eErr != nil {
			return eErr
		}
	}

	var retiredFig, retiredCorr []string
	updated, err := withTxRetry(r.Context(), func() (sqlcgen.Assignment, error) {
		retiredFig, retiredCorr = nil, nil
		tx, bErr := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if bErr != nil {
			return sqlcgen.Assignment{}, bErr
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		liveBatch, lErr := qtx.LockBatchByID(r.Context(), asgn.BatchID)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				return sqlcgen.Assignment{}, errNotFound("记录不存在")
			}
			return sqlcgen.Assignment{}, lErr
		}
		liveAsgn, aErr := qtx.LockAssignmentByID(r.Context(), asgn.ID)
		if aErr != nil {
			if db.IsNotFound(aErr) {
				return sqlcgen.Assignment{}, errNotFound("记录不存在")
			}
			return sqlcgen.Assignment{}, aErr
		}
		if oErr := checkOwner(actor, liveAsgn.OwnerID); oErr != nil {
			return sqlcgen.Assignment{}, oErr
		}

		title := liveAsgn.Title
		if req.Title.Set {
			title = req.Title.Value
		}
		desc := liveAsgn.Description
		if req.Description.Set {
			desc = req.Description.Value
		}
		dueAt := liveAsgn.DueAt
		if hasDueAt {
			dueAt = parsedDue
		}
		allowResub := liveAsgn.AllowResubmit
		if req.AllowResubmit.Set {
			allowResub = req.AllowResubmit.Value
		}
		st := liveAsgn.Status
		if req.Status.Set {
			st = req.Status.Value
		}

		upd, uErr := qtx.UpdateAssignment(r.Context(), sqlcgen.UpdateAssignmentParams{
			ID: liveAsgn.ID, Title: title, Description: desc, DueAt: dueAt,
			AllowResubmit: allowResub, Status: st, UpdatedAt: s.now(),
		})
		if uErr != nil {
			return sqlcgen.Assignment{}, uErr
		}
		if req.AllowLate.Set {
			if alErr := setAssignmentAllowLate(r.Context(), tx, liveAsgn.ID, req.AllowLate.Value); alErr != nil {
				return sqlcgen.Assignment{}, alErr
			}
		}
		if hasDueAt {
			if rErr := recalculateAssignmentSubmissionsIsLateTx(r.Context(), tx, liveAsgn.ID, dueAt); rErr != nil {
				return sqlcgen.Assignment{}, rErr
			}
		}
		if req.Title.Set || req.ShowAnswers.Set {
			prevShow := liveBatch.ShowAnswers
			bTitle := liveBatch.Title
			if req.Title.Set {
				bTitle = req.Title.Value
			}
			bShow := liveBatch.ShowAnswers
			if req.ShowAnswers.Set {
				bShow = req.ShowAnswers.Value
			}
			if bUpdErr := qtx.UpdateBatchTitleAndShowAnswers(r.Context(), sqlcgen.UpdateBatchTitleAndShowAnswersParams{
				ID: liveBatch.ID, Title: bTitle, ShowAnswers: bShow,
			}); bUpdErr != nil {
				return sqlcgen.Assignment{}, bUpdErr
			}
			if req.ShowAnswers.Set && bShow != prevShow {
				liveBatch.Title = bTitle
				liveBatch.ShowAnswers = bShow
				if sErr := s.syncReturnedAssignmentShowAnswersTx(
					r.Context(), tx, qtx, liveBatch, liveAsgn.ID,
					embedByStu, defEmbed, s.now(), &retiredFig, &retiredCorr,
				); sErr != nil {
					return sqlcgen.Assignment{}, sErr
				}
			}
		}
		if cErr := tx.Commit(r.Context()); cErr != nil {
			return sqlcgen.Assignment{}, cErr
		}
		return upd, nil
	})
	if err != nil {
		return err
	}
	s.cleanupRetiredFigureKeys(context.Background(), retiredFig)
	if s.store != nil {
		for _, k := range uniqueStrings(retiredCorr) {
			_ = s.store.Delete(context.Background(), k)
		}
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
