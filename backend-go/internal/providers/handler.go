package providers

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

// Bridge abstracts HTTP auth, rate limiting, JSON decoding, and writing provided by httpx.Server.
type Bridge interface {
	RequireTeacher(r *http.Request) (Actor, error)
	RequireAdmin(r *http.Request) (Actor, error)
	TakeAILimit(userID string) error
	DecodeStrictJSON(w http.ResponseWriter, r *http.Request, dst any) error
	DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, dst any) error
	WriteJSON(w http.ResponseWriter, status int, v any)
	Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc
}

// Handler mounts all /api/providers*, /api/model-catalog, /api/admin/model-catalog/sync,
// and /api/admin/engines/sync-pricing routes onto a chi.Router.
type Handler struct {
	svc    *Service
	bridge Bridge
}

// NewHandler constructs a Handler.
func NewHandler(svc *Service, bridge Bridge) *Handler {
	return &Handler{svc: svc, bridge: bridge}
}

// RegisterRoutes mounts the 11 M1-A provider & catalog endpoints on api (rooted at /api).
func (h *Handler) RegisterRoutes(api chi.Router) {
	api.Post("/providers/capabilities", h.bridge.Wrap(h.handleCapabilities))
	api.Post("/providers/discover-models", h.bridge.Wrap(h.handleDiscoverModels))
	api.Get("/providers", h.bridge.Wrap(h.handleList))
	api.Post("/providers", h.bridge.Wrap(h.handleCreate))
	api.Get("/providers/{id}", h.bridge.Wrap(h.handleGet))
	api.Patch("/providers/{id}", h.bridge.Wrap(h.handlePatch))
	api.Delete("/providers/{id}", h.bridge.Wrap(h.handleDelete))
	api.Post("/providers/{id}/test", h.bridge.Wrap(h.handleTest))

	api.Get("/model-catalog", h.bridge.Wrap(h.handleGetCatalog))
	api.Post("/admin/model-catalog/sync", h.bridge.Wrap(h.handleSyncCatalog))
	api.Post("/admin/engines/sync-pricing", h.bridge.Wrap(h.handleSyncEnginesPricing))
}

type capabilityReq struct {
	API     *string `json:"api"`
	BaseURL *string `json:"baseUrl"`
	Model   *string `json:"model"`
}

func (h *Handler) handleCapabilities(w http.ResponseWriter, r *http.Request) error {
	if _, err := h.bridge.RequireTeacher(r); err != nil {
		return err
	}
	var req capabilityReq
	if err := h.bridge.DecodeStrictJSON(w, r, &req); err != nil {
		return err
	}
	if req.API == nil || !ValidModelAPI(*req.API) || req.BaseURL == nil || req.Model == nil {
		return errBad("数据校验失败")
	}
	baseURL, ok := validateURLString(*req.BaseURL, 0)
	if !ok {
		return errBad("数据校验失败")
	}
	model, ok := validateTitle(*req.Model)
	if !ok {
		return errBad("数据校验失败")
	}
	h.bridge.WriteJSON(w, http.StatusOK, GetMaxThinkingCapability(*req.API, baseURL, model))
	return nil
}

func (h *Handler) handleList(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	list, err := h.svc.List(r.Context(), actor)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusOK, list)
	return nil
}

func (h *Handler) handleGet(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id := chi.URLParam(r, "id")
	if !validIDRe.MatchString(id) {
		return errBad("数据校验失败")
	}
	view, err := h.svc.Get(r.Context(), actor, id)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusOK, view)
	return nil
}

type createProviderReq struct {
	Name           *string                `json:"name"`
	API            optionalString         `json:"api"`
	BaseURL        *string                `json:"baseUrl"`
	Model          *string                `json:"model"`
	Thinking       optionalString         `json:"thinking"`
	EmbeddingModel optionalNullableString `json:"embeddingModel"`
	Shared         optionalBool           `json:"shared"`
	InputCost      optionalFloat64        `json:"inputCost"`
	OutputCost     optionalFloat64        `json:"outputCost"`
	APIKey         *string                `json:"apiKey"`
}

func (h *Handler) handleCreate(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req createProviderReq
	if err := h.bridge.DecodeStrictJSON(w, r, &req); err != nil {
		return err
	}
	if req.Name == nil || req.BaseURL == nil || req.Model == nil || req.APIKey == nil {
		return errBad("数据校验失败")
	}
	name, ok := validateTitle(*req.Name)
	if !ok {
		return errBad("数据校验失败")
	}
	baseURL, ok := validateURLString(*req.BaseURL, 0)
	if !ok {
		return errBad("数据校验失败")
	}
	model, ok := validateTitle(*req.Model)
	if !ok {
		return errBad("数据校验失败")
	}
	if !validateAPIKey(*req.APIKey, 1, 4096) {
		return errBad("数据校验失败")
	}

	api := APIOpenAICompletions
	if req.API.Set {
		if !ValidModelAPI(req.API.Value) {
			return errBad("数据校验失败")
		}
		api = req.API.Value
	}
	thinking := ThinkingOff
	if req.Thinking.Set {
		if !ValidThinkingLevel(req.Thinking.Value) {
			return errBad("数据校验失败")
		}
		thinking = req.Thinking.Value
	}
	var embModel *string
	if req.EmbeddingModel.Set && req.EmbeddingModel.Value != nil {
		v, ok := validateTitle(*req.EmbeddingModel.Value)
		if !ok {
			return errBad("数据校验失败")
		}
		embModel = &v
	}
	inCost, outCost := 0.0, 0.0
	if req.InputCost.Set {
		if !validateCost(req.InputCost.Value) {
			return errBad("数据校验失败")
		}
		inCost = req.InputCost.Value
	}
	if req.OutputCost.Set {
		if !validateCost(req.OutputCost.Value) {
			return errBad("数据校验失败")
		}
		outCost = req.OutputCost.Value
	}

	view, err := h.svc.Create(r.Context(), actor, CreateInput{
		Name:           name,
		API:            api,
		BaseURL:        baseURL,
		Model:          model,
		Thinking:       thinking,
		EmbeddingModel: embModel,
		Shared:         req.Shared.Set && req.Shared.Value,
		InputCost:      inCost,
		OutputCost:     outCost,
		APIKey:         *req.APIKey,
	})
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusCreated, view)
	return nil
}

type patchProviderReq struct {
	Name           optionalString         `json:"name"`
	API            optionalString         `json:"api"`
	BaseURL        optionalString         `json:"baseUrl"`
	Model          optionalString         `json:"model"`
	Thinking       optionalString         `json:"thinking"`
	EmbeddingModel optionalNullableString `json:"embeddingModel"`
	Shared         optionalBool           `json:"shared"`
	InputCost      optionalFloat64        `json:"inputCost"`
	OutputCost     optionalFloat64        `json:"outputCost"`
	APIKey         optionalString         `json:"apiKey"`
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
	var req patchProviderReq
	if err := h.bridge.DecodeStrictJSON(w, r, &req); err != nil {
		return err
	}

	var patch PatchInput
	if req.Name.Set {
		v, ok := validateTitle(req.Name.Value)
		if !ok {
			return errBad("数据校验失败")
		}
		patch.Name = &v
	}
	if req.API.Set {
		if !ValidModelAPI(req.API.Value) {
			return errBad("数据校验失败")
		}
		v := req.API.Value
		patch.API = &v
	}
	if req.BaseURL.Set {
		v, ok := validateURLString(req.BaseURL.Value, 0)
		if !ok {
			return errBad("数据校验失败")
		}
		patch.BaseURL = &v
	}
	if req.Model.Set {
		v, ok := validateTitle(req.Model.Value)
		if !ok {
			return errBad("数据校验失败")
		}
		patch.Model = &v
	}
	if req.Thinking.Set {
		if !ValidThinkingLevel(req.Thinking.Value) {
			return errBad("数据校验失败")
		}
		v := req.Thinking.Value
		patch.Thinking = &v
	}
	if req.EmbeddingModel.Set {
		patch.HasEmbeddingModel = true
		if req.EmbeddingModel.Value != nil {
			v, ok := validateTitle(*req.EmbeddingModel.Value)
			if !ok {
				return errBad("数据校验失败")
			}
			patch.EmbeddingModel = &v
		}
	}
	if req.Shared.Set {
		v := req.Shared.Value
		patch.Shared = &v
	}
	if req.InputCost.Set {
		if !validateCost(req.InputCost.Value) {
			return errBad("数据校验失败")
		}
		v := req.InputCost.Value
		patch.InputCost = &v
	}
	if req.OutputCost.Set {
		if !validateCost(req.OutputCost.Value) {
			return errBad("数据校验失败")
		}
		v := req.OutputCost.Value
		patch.OutputCost = &v
	}
	if req.APIKey.Set {
		if !validateAPIKey(req.APIKey.Value, 1, 4096) {
			return errBad("数据校验失败")
		}
		v := req.APIKey.Value
		patch.APIKey = &v
	}

	view, err := h.svc.Patch(r.Context(), actor, id, patch)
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

type testProviderReq struct {
	VerifyVision optionalBool `json:"verifyVision"`
}

func (h *Handler) handleTest(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id := chi.URLParam(r, "id")
	if !validIDRe.MatchString(id) {
		return errBad("数据校验失败")
	}
	var req testProviderReq
	if err := h.bridge.DecodeOptionalStrictJSON(w, r, &req); err != nil {
		return err
	}
	var verifyVision *bool
	if req.VerifyVision.Set {
		v := req.VerifyVision.Value
		verifyVision = &v
	}
	res, err := h.svc.TestConnection(r.Context(), actor, id, verifyVision, h.bridge.TakeAILimit)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusOK, res)
	return nil
}
