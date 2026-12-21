package providers

import (
	"net/http"
	"strings"
)

func (h *Handler) handleGetCatalog(w http.ResponseWriter, r *http.Request) error {
	if _, err := h.bridge.RequireTeacher(r); err != nil {
		return err
	}
	query := r.URL.Query()
	qVals := query["q"]
	provVals := query["provider"]
	if len(qVals) > 1 || len(provVals) > 1 {
		return errBad("数据校验失败")
	}
	q := ""
	if len(qVals) == 1 {
		q = strings.TrimSpace(qVals[0])
	}
	prov := ""
	if len(provVals) == 1 {
		prov = strings.TrimSpace(provVals[0])
	}
	if qn, ok := utf16Len(q); !ok || qn > 120 {
		return errBad("数据校验失败")
	}
	if pn, ok := utf16Len(prov); !ok || pn > 80 {
		return errBad("数据校验失败")
	}
	h.bridge.WriteJSON(w, http.StatusOK, h.svc.GetCatalog(r.Context(), q, prov))
	return nil
}

type syncCatalogReq struct {
	Source    optionalString `json:"source"`
	CustomURL optionalString `json:"customUrl"`
}

func (h *Handler) handleSyncCatalog(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireAdmin(r)
	if err != nil {
		return err
	}
	var req syncCatalogReq
	if err := h.bridge.DecodeOptionalStrictJSON(w, r, &req); err != nil {
		return err
	}
	source := SourceModelsDev
	if req.Source.Set {
		if !ValidCatalogSource(req.Source.Value) {
			return errBad("数据校验失败")
		}
		source = req.Source.Value
	}
	customURL := ""
	if req.CustomURL.Set {
		u, ok := validateURLString(req.CustomURL.Value, 1000)
		if !ok {
			return errBad("数据校验失败")
		}
		customURL = u
	}
	if err := h.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}
	summary, err := h.svc.SyncCatalog(r.Context(), source, customURL)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusOK, summary)
	return nil
}

type syncPricingReq struct {
	OnlyZeroCost optionalBool `json:"onlyZeroCost"`
}

func (h *Handler) handleSyncEnginesPricing(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireAdmin(r)
	if err != nil {
		return err
	}
	var req syncPricingReq
	if err := h.bridge.DecodeOptionalStrictJSON(w, r, &req); err != nil {
		return err
	}
	if err := h.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}
	res, err := h.svc.SyncEnginesPricing(r.Context(), req.OnlyZeroCost.Set && req.OnlyZeroCost.Value)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusOK, res)
	return nil
}

type discoverModelsReq struct {
	API        *string        `json:"api"`
	BaseURL    *string        `json:"baseUrl"`
	APIKey     optionalString `json:"apiKey"`
	ProviderID optionalString `json:"providerId"`
}

func (h *Handler) handleDiscoverModels(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req discoverModelsReq
	if err := h.bridge.DecodeStrictJSON(w, r, &req); err != nil {
		return err
	}
	if req.API == nil || !ValidModelAPI(*req.API) || req.BaseURL == nil {
		return errBad("数据校验失败")
	}
	baseURL, ok := validateURLString(*req.BaseURL, 1000)
	if !ok {
		return errBad("数据校验失败")
	}
	apiKey := ""
	if req.APIKey.Set {
		if strings.ContainsAny(req.APIKey.Value, "\x00\r\n") {
			return errBad("数据校验失败")
		}
		trimmed := strings.TrimSpace(req.APIKey.Value)
		if n, ok := utf16Len(trimmed); !ok || n > 2000 {
			return errBad("数据校验失败")
		}
		apiKey = trimmed
	}
	providerID := ""
	if req.ProviderID.Set {
		if !validIDRe.MatchString(req.ProviderID.Value) {
			return errBad("数据校验失败")
		}
		providerID = req.ProviderID.Value
	}

	res, err := h.svc.DiscoverModels(r.Context(), actor, DiscoverInput{
		API:        *req.API,
		BaseURL:    baseURL,
		APIKey:     apiKey,
		ProviderID: providerID,
	}, h.bridge.TakeAILimit)
	if err != nil {
		return err
	}
	h.bridge.WriteJSON(w, http.StatusOK, res)
	return nil
}
