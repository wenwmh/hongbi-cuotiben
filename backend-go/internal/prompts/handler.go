package prompts

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"

	"github.com/go-chi/chi/v5"
)

var validIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

// Bridge abstracts the HTTP auth, JSON decoding, and error/response writing supplied by httpx.Server.
type Bridge interface {
	RequireTeacher(r *http.Request) (Actor, error)
	DecodeStrictJSON(w http.ResponseWriter, r *http.Request, dst any) error
	DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, dst any) error
	WriteJSON(w http.ResponseWriter, status int, v any)
	Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc
}

type optionalString struct {
	Set   bool
	Value string
}

func (o *optionalString) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Set = true
	o.Value = s
	return nil
}

type optionalNullableString struct {
	Set   bool
	Value *string
}

func (o *optionalNullableString) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		o.Value = nil
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Value = &s
	return nil
}

// Handler mounts all /api/prompt-templates* routes onto a chi.Router.
type Handler struct {
	svc    *Service
	bridge Bridge
}

// NewHandler constructs a Handler for prompt template routes.
func NewHandler(svc *Service, bridge Bridge) *Handler {
	return &Handler{svc: svc, bridge: bridge}
}

// RegisterRoutes mounts the 6 /prompt-templates routes on api (which is rooted at /api).
func (h *Handler) RegisterRoutes(api chi.Router) {
	api.Get("/prompt-templates", h.bridge.Wrap(h.handleList))
	api.Post("/prompt-templates", h.bridge.Wrap(h.handleCreate))
	api.Post("/prompt-templates/preview", h.bridge.Wrap(h.handlePreview))
	api.Patch("/prompt-templates/{id}", h.bridge.Wrap(h.handlePatch))
	api.Delete("/prompt-templates/{id}", h.bridge.Wrap(h.handleDelete))
	api.Post("/prompt-templates/{id}/clone", h.bridge.Wrap(h.handleClone))
}

func (h *Handler) handleList(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	scopeVals := r.URL.Query()["scope"]
	if len(scopeVals) > 1 {
		return errBad("数据校验失败")
	}
	scope := ""
	if len(scopeVals) == 1 {
		scope = scopeVals[0]
		if !ValidScope(scope) {
			return errBad("数据校验失败")
		}
	}
	list, err := h.svc.List(r.Context(), actor, scope)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusOK, list)
	return nil
}

type createReq struct {
	Scope       *string        `json:"scope"`
	Name        *string        `json:"name"`
	Description optionalString `json:"description"`
	Body        *string        `json:"body"`
}

func (h *Handler) handleCreate(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req createReq
	if err := h.bridge.DecodeStrictJSON(w, r, &req); err != nil {
		return err
	}
	if req.Scope == nil || !ValidScope(*req.Scope) || req.Name == nil || req.Body == nil {
		return errBad("数据校验失败")
	}
	name, ok := validateTrimmedSafe(*req.Name, 1, 200)
	if !ok {
		return errBad("数据校验失败")
	}
	body, ok := validateTrimmedSafe(*req.Body, 1, 16000)
	if !ok {
		return errBad("数据校验失败")
	}
	desc := ""
	if req.Description.Set {
		if !validateSafeText(req.Description.Value, 1000) {
			return errBad("数据校验失败")
		}
		desc = req.Description.Value
	}

	view, err := h.svc.Create(r.Context(), actor, CreateInput{
		Scope:       *req.Scope,
		Name:        name,
		Description: desc,
		Body:        body,
	})
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusCreated, view)
	return nil
}

type patchReq struct {
	Name        optionalString `json:"name"`
	Description optionalString `json:"description"`
	Body        optionalString `json:"body"`
}

func (h *Handler) handlePatch(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id := chi.URLParam(r, "id")
	if !validIDRe.MatchString(id) {
		return errBad("数据校验失败")
	}
	var req patchReq
	if err := h.bridge.DecodeStrictJSON(w, r, &req); err != nil {
		return err
	}
	if !req.Name.Set && !req.Description.Set && !req.Body.Set {
		return errBad("数据校验失败")
	}

	var patch PatchInput
	if req.Name.Set {
		v, ok := validateTrimmedSafe(req.Name.Value, 1, 200)
		if !ok {
			return errBad("数据校验失败")
		}
		patch.Name = &v
	}
	if req.Description.Set {
		if !validateSafeText(req.Description.Value, 1000) {
			return errBad("数据校验失败")
		}
		v := req.Description.Value
		patch.Description = &v
	}
	if req.Body.Set {
		v, ok := validateTrimmedSafe(req.Body.Value, 1, 16000)
		if !ok {
			return errBad("数据校验失败")
		}
		patch.Body = &v
	}

	view, err := h.svc.Update(r.Context(), actor, id, patch)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusOK, view)
	return nil
}

func (h *Handler) handleDelete(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id := chi.URLParam(r, "id")
	if !validIDRe.MatchString(id) {
		return errBad("数据校验失败")
	}
	if err := h.svc.Delete(r.Context(), actor, id); err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusNoContent, nil)
	return nil
}

type cloneReq struct {
	Name optionalString `json:"name"`
}

func (h *Handler) handleClone(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id := chi.URLParam(r, "id")
	if !validIDRe.MatchString(id) {
		return errBad("数据校验失败")
	}
	var req cloneReq
	if err := h.bridge.DecodeOptionalStrictJSON(w, r, &req); err != nil {
		return err
	}
	var customName *string
	if req.Name.Set {
		v, ok := validateTrimmedSafe(req.Name.Value, 1, 200)
		if !ok {
			return errBad("数据校验失败")
		}
		customName = &v
	}
	view, err := h.svc.Clone(r.Context(), actor, id, customName)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusCreated, view)
	return nil
}

type previewReq struct {
	Scope        *string                `json:"scope"`
	TemplateID   optionalNullableString `json:"templateId"`
	Body         optionalString         `json:"body"`
	Instructions optionalString         `json:"instructions"`
}

func (h *Handler) handlePreview(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req previewReq
	if err := h.bridge.DecodeStrictJSON(w, r, &req); err != nil {
		return err
	}
	if req.Scope == nil || !ValidScope(*req.Scope) {
		return errBad("数据校验失败")
	}

	in := PreviewInput{Scope: *req.Scope}
	if req.TemplateID.Set && req.TemplateID.Value != nil {
		if !validIDRe.MatchString(*req.TemplateID.Value) {
			return errBad("数据校验失败")
		}
		in.TemplateID = *req.TemplateID.Value
	}
	if req.Body.Set {
		if !validateSafeText(req.Body.Value, 16000) {
			return errBad("数据校验失败")
		}
		in.Body = req.Body.Value
		in.HasBody = true
	}
	if req.Instructions.Set {
		if !validateSafeText(req.Instructions.Value, 100000) {
			return errBad("数据校验失败")
		}
		in.Instructions = req.Instructions.Value
	}

	res, err := h.svc.Preview(r.Context(), actor, in)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusOK, res)
	return nil
}

func validateSafeText(s string, maxUTF16 int) bool {
	if strings.ContainsRune(s, '\x00') {
		return false
	}
	n, ok := utf16Len(s)
	return ok && n <= maxUTF16
}

func validateTrimmedSafe(s string, minUTF16, maxUTF16 int) (string, bool) {
	if strings.ContainsRune(s, '\x00') {
		return "", false
	}
	trimmed := strings.TrimSpace(s)
	n, ok := utf16Len(trimmed)
	return trimmed, ok && n >= minUTF16 && n <= maxUTF16
}
