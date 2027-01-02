package extract

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

type redrawFigureReq struct {
	FigureKind   *string `json:"figureKind"`
	Instructions *string `json:"instructions"`
}

type redrawTarget struct {
	OwnerID    string
	StemLatex  string
	Parts      []figures.QuestionPart
	FigureKind string
	QuestionID string
	PaperID    string
	UpdatedAt  time.Time
}

type redrawnOutput struct {
	QuestionID  string
	BasedOn     time.Time
	FigureSvg   string
	FigureTikz  string
	DiagramSpec json.RawMessage
	FigureKind  string
	FigureMode  string
}

func decodeOptionalRedrawBody(w http.ResponseWriter, r *http.Request) (redrawFigureReq, error) {
	var req redrawFigureReq
	if r.Body == nil {
		return req, nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 64*1024+1))
	if err != nil {
		return req, assets.ErrBadRequest("请求体读取失败")
	}
	if len(raw) > 64*1024 {
		return req, assets.ErrPayloadTooLarge("请求体过大")
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return req, nil
	}
	r2 := r.Clone(r.Context())
	r2.Body = io.NopCloser(bytes.NewReader(raw))
	r2.ContentLength = int64(len(raw))
	if err := assets.DecodeStrictJSON(w, r2, 64*1024, &req); err != nil {
		return req, err
	}
	if req.FigureKind != nil {
		switch *req.FigureKind {
		case "geometry", "function_plot", "chart", "circuit":
		default:
			return req, assets.ErrBadRequest("不支持的 figureKind 类型")
		}
	}
	if req.Instructions != nil {
		if strings.ContainsRune(*req.Instructions, 0) || len([]rune(*req.Instructions)) > 2000 {
			return req, assets.ErrBadRequest("重绘说明格式无效")
		}
	}
	return req, nil
}

func (s *Service) runRedrawCore(
	reqCtx, opCtx context.Context,
	actor assets.Actor,
	target redrawTarget,
	body redrawFigureReq,
) (*redrawnOutput, error) {
	if err := requireOwnerOrAdmin(actor, target.OwnerID); err != nil {
		return nil, err
	}
	if err := assertNotAborted(reqCtx, opCtx, "AI 矢量重绘超时，请重试"); err != nil {
		return nil, err
	}
	modelCfg, err := ResolveModelConfig(opCtx, s.q, s.box, target.OwnerID, "", "paper", true)
	if err != nil {
		return nil, assets.ErrConflict(err.Error())
	}
	if err := assertNotAborted(reqCtx, opCtx, "AI 矢量重绘超时，请重试"); err != nil {
		return nil, err
	}
	if err := s.limitAI(actor.ID); err != nil {
		return nil, err
	}

	savedKind := "geometry"
	if body.FigureKind != nil && *body.FigureKind != "" {
		savedKind = *body.FigureKind
	} else if IsProgrammaticDiagramKind(target.FigureKind) {
		savedKind = target.FigureKind
	}
	var instructions string
	if body.Instructions != nil {
		instructions = strings.TrimSpace(*body.Instructions)
	}
	var partRefs []DiagramPartRef
	for _, p := range target.Parts {
		partRefs = append(partRefs, DiagramPartRef{PartNo: p.PartNo, StemLatex: p.StemLatex})
	}

	synth, err := SynthesizeQuestionDiagram(opCtx, SynthesizeDiagramInput{
		Engine: s.engine, Config: *modelCfg, PyTools: s.py,
		StemLatex: target.StemLatex, Instructions: instructions, Parts: partRefs, FigureKind: savedKind,
		MaxModelCalls:      2,
		LoadReferenceImage: func(ctx context.Context) (*agent.PageImage, error) { return s.redrawReference(ctx, target) },
		OnMeta: func(m agent.AIMeta) {
			if s.recordAuxUsage != nil {
				s.recordAuxUsage(actor.ID, m)
			}
		},
	})
	if err != nil {
		if aerr := assertNotAborted(reqCtx, opCtx, "AI 矢量重绘超时，请重试"); aerr != nil {
			return nil, aerr
		}
		return nil, assets.ErrUnprocessableEntity(err.Error())
	}
	if err := assertNotAborted(reqCtx, opCtx, "AI 矢量重绘超时，请重试"); err != nil {
		return nil, err
	}
	if synth == nil {
		return nil, assets.ErrUnprocessableEntity("该配图类型无法重绘，请提供合规 SVG")
	}
	specRaw, _ := json.Marshal(synth.DiagramSpec)
	return &redrawnOutput{
		QuestionID: target.QuestionID, BasedOn: target.UpdatedAt,
		FigureSvg: synth.FigureSvg, FigureTikz: synth.FigureTikz,
		DiagramSpec: specRaw, FigureKind: savedKind, FigureMode: "svg",
	}, nil
}

func (s *Service) handleRedrawPaperQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.requireTeacher(r)
	if err != nil {
		return err
	}
	body, err := decodeOptionalRedrawBody(w, r)
	if err != nil {
		return err
	}
	paperID := chi.URLParam(r, "id")
	pqID := chi.URLParam(r, "qid")

	p, err := s.q.GetPaperByID(r.Context(), paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, p.OwnerID); err != nil {
		return err
	}
	if p.Status != "done" {
		return assets.ErrConflict("试卷尚未完成")
	}
	existingPQ, err := s.q.GetPaperQuestionByID(r.Context(), pqID)
	if err != nil || existingPQ.PaperID != p.ID {
		return assets.ErrNotFound("题目不存在")
	}
	poolQ, err := s.q.GetQuestionByID(r.Context(), existingPQ.QuestionID)
	if err != nil || poolQ.OwnerID != p.OwnerID {
		return assets.ErrNotFound("题库原题不存在")
	}
	nextKind := resolveRedrawNextKind(poolQ.FigureKind, body.FigureKind)
	if isDestructiveRedraw(poolQ.PoolStatus, poolQ.FigureKind, poolQ.FigureSvg, poolQ.ReviewedSvgHash, nextKind) {
		linkedPIDs, lerr := s.q.ListLinkedPaperIDsForQuestion(r.Context(), poolQ.ID)
		if lerr != nil {
			return lerr
		}
		if terminal, terr := isPaperSetTerminal(r.Context(), s.pool, append(linkedPIDs, p.ID)); terr != nil {
			return terr
		} else if terminal {
			return assets.ErrConflict(errTerminalRedrawMsg)
		}
	}
	target := redrawTarget{
		OwnerID: poolQ.OwnerID, StemLatex: poolQ.StemLatex, Parts: decodePartsJSON(poolQ.Parts),
		FigureKind: poolQ.FigureKind, QuestionID: poolQ.ID, PaperID: p.ID, UpdatedAt: poolQ.UpdatedAt,
	}
	opCtx, cancel := context.WithTimeout(r.Context(), interactiveAITimeout)
	defer cancel()
	redrawn, err := s.runRedrawCore(r.Context(), opCtx, actor, target, body)
	if err != nil {
		return err
	}

	updatedPQ, err := s.commitRedrawPaperQuestionTx(r.Context(), opCtx, actor, paperID, pqID, redrawn)
	if err != nil {
		return err
	}
	view := pqViewFromRow(updatedPQ)
	var sp *int
	if s.pool != nil && s.pool.QueryRow(r.Context(), `SELECT source_page FROM paper_items WHERE id = $1`, pqID).Scan(&sp) == nil && sp != nil && *sp >= 1 {
		view.SourcePage = sp
	}
	assets.WriteJSON(w, http.StatusOK, view)
	return nil
}

// Prefer a fresh crop of the original page. An illustration may have
// had handwriting erased and a nested option cannot stand in for the stem.
func (s *Service) redrawReference(ctx context.Context, target redrawTarget) (*agent.PageImage, error) {
	items, err := s.q.ListPaperQuestionsByQuestionID(ctx, target.QuestionID)
	if err != nil {
		return nil, err
	}
	for i, item := range items {
		if item.PaperID == target.PaperID {
			items[0], items[i] = items[i], items[0]
			break
		}
	}
	// Older extractions keyed regions by the pool question instead of the paper item.
	legacy, err := s.q.ListSpatialRegionsByTarget(ctx, target.QuestionID)
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		if item.OwnerID != target.OwnerID {
			continue
		}
		regions, err := s.q.ListSpatialRegionsByTarget(ctx, item.ID)
		if err != nil {
			return nil, err
		}
		if item.ID != target.QuestionID {
			regions = append(regions, legacy...)
		}
		if len(regions) == 0 {
			continue
		}
		pages, err := s.q.ListDocumentPagesByPaper(ctx, item.PaperID)
		if err != nil {
			return nil, err
		}
		for _, region := range regions {
			if region.TargetType != "question_stem_figure" || region.VerificationStatus == "page_mismatch_warning" {
				continue
			}
			box := parseOptionalBBox(region.BboxNorm)
			if box == nil || IsDegenerateFigureBBox(*box) {
				continue
			}
			for _, page := range pages {
				if page.ID != region.DocumentPageID || page.FullImageKey == "" {
					continue
				}
				full, err := s.store.Get(ctx, page.FullImageKey, maxRenderedPageBytes)
				if err != nil {
					continue
				}
				img, err := assets.DecodeImageBounded(full, assets.MaxDecodeImageDim, assets.MaxAuditImagePixels)
				if err != nil {
					continue
				}
				crop := cropImageInMemory(img, *box)
				if len(crop) == 0 {
					continue
				}
				scaled, mime := resizeRawImageMaxEdge(crop, 1280, 90)
				return &agent.PageImage{Page: int(page.PageIndex), Data: base64.StdEncoding.EncodeToString(scaled),
					MimeType: mime, Label: "原题局部配图参考"}, nil
			}
		}
	}
	// Older imports and questions whose source paper was removed may only
	// have private evidence. A nested choice or part is never a stem reference.
	var key string
	if err := s.pool.QueryRow(ctx, `SELECT coalesce(nullif(evidence_image_key,''),panel_evidence->>'stem','')
 FROM questions WHERE id=$1 AND owner_id=$2`, target.QuestionID, target.OwnerID).Scan(&key); err != nil {
		return nil, err
	}
	if key == "" || s.store == nil {
		return nil, nil
	}
	raw, err := s.store.Get(ctx, key, maxRenderedPageBytes)
	if err != nil {
		return nil, err
	}
	scaled, mime := resizeRawImageMaxEdge(raw, 1280, 90)
	return &agent.PageImage{Page: 1, Data: base64.StdEncoding.EncodeToString(scaled), MimeType: mime, Label: "原题局部配图参考"}, nil
}
