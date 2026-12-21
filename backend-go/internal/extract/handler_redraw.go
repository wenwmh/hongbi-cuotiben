package extract

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

type redrawFigureReq struct {
	FigureKind   *string `json:"figureKind"`
	Instructions *string `json:"instructions"`
}

type redrawTarget struct {
	OwnerID        string
	StemLatex      string
	Parts          []figures.QuestionPart
	FigureKind     string
	FigureImageKey *string
}

type redrawnOutput struct {
	FigureSvg   string
	FigureTikz  string
	DiagramSpec json.RawMessage
	FigureKind  string
	FigureMode  string
}

func decodeOptionalRedrawBody(w http.ResponseWriter, r *http.Request) (redrawFigureReq, error) {
	var req redrawFigureReq
	if r.Body == nil || (strings.TrimSpace(r.Header.Get("Content-Type")) == "" && r.ContentLength == 0) {
		return req, nil
	}
	if err := assets.DecodeStrictJSON(w, r, 64*1024, &req); err != nil {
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
	fallbackRef func(ctx context.Context) ([]byte, error),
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
	} else if IsProgrammaticDiagramKind(target.FigureKind) || target.FigureKind == "circuit" {
		savedKind = target.FigureKind
	}
	synthKind := savedKind
	if synthKind == "circuit" {
		synthKind = "geometry"
	}

	var refImg *agent.PageImage
	var refBuf []byte
	if target.FigureImageKey != nil && strings.TrimSpace(*target.FigureImageKey) != "" {
		if data, gerr := s.store.Get(opCtx, strings.TrimSpace(*target.FigureImageKey), maxCroppedFigBytes); gerr == nil && len(data) > 0 {
			refBuf = data
		}
	}
	if len(refBuf) == 0 && fallbackRef != nil {
		if data, ferr := fallbackRef(opCtx); ferr == nil && len(data) > 0 {
			refBuf = data
		}
	}
	if err := assertNotAborted(reqCtx, opCtx, "AI 矢量重绘超时，请重试"); err != nil {
		return nil, err
	}
	if len(refBuf) > 0 {
		mime := assets.DetectServingMime(refBuf)
		if mime != "image/png" && mime != "image/webp" {
			mime = "image/jpeg"
		}
		refImg = &agent.PageImage{
			Page: 1, Data: base64.StdEncoding.EncodeToString(refBuf),
			MimeType: mime, Label: "原题局部配图参考",
		}
	}

	chunks := []string{target.StemLatex}
	if savedKind == "circuit" {
		chunks = append(chunks, "【图类说明】本题为电路/物理示意图，请使用几何线段、圆与标注点清晰绘制器件与连线。")
	}
	if body.Instructions != nil && strings.TrimSpace(*body.Instructions) != "" {
		chunks = append(chunks, "【教师重绘补充要求】"+strings.TrimSpace(*body.Instructions))
	}
	var partRefs []DiagramPartRef
	for _, p := range target.Parts {
		partRefs = append(partRefs, DiagramPartRef{PartNo: p.PartNo, StemLatex: p.StemLatex})
	}

	synth, err := SynthesizeQuestionDiagram(opCtx, SynthesizeDiagramInput{
		Engine: s.engine, Config: *modelCfg, PyTools: s.py,
		StemLatex: strings.Join(chunks, "\n\n"), Parts: partRefs, FigureKind: synthKind,
		ReferenceImage: refImg,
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
		return nil, &assets.StatusError{Status: http.StatusBadGateway, Message: "AI 矢量重绘未成功，请补充重绘说明后重试或保留原图配图"}
	}
	if err := assertNotAborted(reqCtx, opCtx, "AI 矢量重绘超时，请重试"); err != nil {
		return nil, err
	}
	if synth == nil {
		return nil, &assets.StatusError{Status: http.StatusBadGateway, Message: "AI 矢量重绘未成功，请补充重绘说明后重试或保留原图配图"}
	}
	specRaw, _ := json.Marshal(synth.DiagramSpec)
	return &redrawnOutput{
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
	target := redrawTarget{
		OwnerID: p.OwnerID, StemLatex: existingPQ.StemLatex,
		Parts: decodePartsJSON(existingPQ.Parts), FigureKind: existingPQ.FigureKind,
		FigureImageKey: existingPQ.FigureImageKey,
	}
	if existingPQ.QuestionID != nil && *existingPQ.QuestionID != "" {
		if poolQ, qerr := s.q.GetQuestionByID(r.Context(), *existingPQ.QuestionID); qerr == nil {
			target.StemLatex = poolQ.StemLatex
			target.Parts = decodePartsJSON(poolQ.Parts)
			target.FigureKind = poolQ.FigureKind
			target.FigureImageKey = poolQ.FigureImageKey
		}
	}

	opCtx, cancel := context.WithTimeout(r.Context(), interactiveAITimeout)
	defer cancel()
	fallbackRef := func(c context.Context) ([]byte, error) {
		targets := []string{existingPQ.ID}
		if existingPQ.QuestionID != nil && *existingPQ.QuestionID != "" {
			targets = append(targets, *existingPQ.QuestionID)
		}
		sr, serr := s.q.FindPreferredSpatialRegionForQuestion(c, sqlcgen.FindPreferredSpatialRegionForQuestionParams{
			OwnerID: p.ID, Column2: targets,
		})
		if serr == nil && sr.FullImageKey != "" {
			if fullBuf, gerr := s.store.Get(c, sr.FullImageKey, maxRenderedPageBytes); gerr == nil && len(fullBuf) > 0 {
				var box [4]float64
				if json.Unmarshal(sr.BboxNorm, &box) == nil && sr.VerificationStatus != "page_mismatch_warning" {
					if img, derr := assets.DecodeImageBounded(fullBuf, assets.MaxDecodeImageDim, assets.MaxAuditImagePixels); derr == nil {
						if crop := cropImageInMemory(img, box); len(crop) > 0 {
							return crop, nil
						}
					}
				}
				return fullBuf, nil
			}
		}
		return nil, nil
	}

	redrawn, err := s.runRedrawCore(r.Context(), opCtx, actor, target, body, fallbackRef)
	if err != nil {
		return err
	}

	tx, err := s.pool.BeginTx(opCtx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	qtx := s.q.WithTx(tx)

	if err := assertNotAborted(r.Context(), opCtx, "AI 矢量重绘超时，请重试"); err != nil {
		return err
	}
	paperSet := map[string]struct{}{p.ID: {}}
	var qid string
	if existingPQ.QuestionID != nil && *existingPQ.QuestionID != "" {
		qid = *existingPQ.QuestionID
		linked, lerr := qtx.ListLinkedPaperIDsForQuestion(opCtx, qid)
		if lerr != nil {
			return lerr
		}
		for _, pid := range linked {
			paperSet[pid] = struct{}{}
		}
	}
	lockedPapers := make(map[string]sqlcgen.LockPaperByIDRow, len(paperSet))
	var times []time.Time
	for _, pid := range sortedSetKeys(paperSet) {
		lp, perr := qtx.LockPaperByID(opCtx, pid)
		if perr != nil {
			if db.IsNotFound(perr) {
				if pid == p.ID {
					return assets.ErrNotFound("记录不存在")
				}
				continue
			}
			return perr
		}
		lockedPapers[pid] = lp
		times = append(times, lp.UpdatedAt)
	}
	livePaper := lockedPapers[p.ID]
	if err := requireOwnerOrAdmin(actor, livePaper.OwnerID); err != nil {
		return err
	}
	if livePaper.Status != "done" {
		return assets.ErrConflict("试卷尚未完成")
	}
	if qid != "" {
		if lq, lerr := qtx.LockQuestionByID(opCtx, qid); lerr == nil {
			times = append(times, lq.UpdatedAt)
		}
	}
	stamp := nextMonotonicTime(times...)
	svg, tikz := redrawn.FigureSvg, redrawn.FigureTikz

	var updatedPQ sqlcgen.UpdatePaperQuestionRedrawFieldsRow
	if qid != "" {
		if _, err := qtx.UpdateQuestionRedrawFields(opCtx, sqlcgen.UpdateQuestionRedrawFieldsParams{
			ID: qid, FigureSvg: &svg, FigureTikz: &tikz, DiagramSpec: redrawn.DiagramSpec,
			FigureKind: redrawn.FigureKind, FigureMode: "svg", UpdatedAt: stamp,
		}); err != nil {
			return err
		}
		if err := syncRedrawToPapersAndMistakesTx(opCtx, qtx, qid, lockedPapers, redrawn, stamp); err != nil {
			return err
		}
		refreshed, err := qtx.GetPaperQuestionByID(opCtx, existingPQ.ID)
		if err != nil {
			return err
		}
		updatedPQ = sqlcgen.UpdatePaperQuestionRedrawFieldsRow(refreshed)
	} else {
		saved, err := qtx.UpdatePaperQuestionRedrawFields(opCtx, sqlcgen.UpdatePaperQuestionRedrawFieldsParams{
			ID: existingPQ.ID, FigureSvg: &svg, FigureTikz: &tikz, DiagramSpec: redrawn.DiagramSpec,
			FigureKind: redrawn.FigureKind, FigureMode: "svg", UpdatedAt: stamp,
		})
		if err != nil {
			return err
		}
		updatedPQ = saved
		if err := rerenderPaperLatexTx(opCtx, qtx, livePaper, stamp); err != nil {
			return err
		}
		emptyQ := ""
		if mistakes, merr := qtx.LockLinkedMistakesByQuestionAndPQs(opCtx, sqlcgen.LockLinkedMistakesByQuestionAndPQsParams{
			QuestionID: &emptyQ, Column2: []string{existingPQ.ID},
		}); merr == nil {
			for _, m := range mistakes {
				_ = qtx.UpdateMistakeRedrawFigure(opCtx, sqlcgen.UpdateMistakeRedrawFigureParams{
					ID: m.ID, FigureSvg: &svg, FigureMode: "svg", UpdatedAt: stamp,
				})
			}
		}
	}

	// CRITICAL: Final AbortSignal check right before COMMIT — zero dirty writes on cancel!
	if err := assertNotAborted(r.Context(), opCtx, "AI 矢量重绘超时，请重试"); err != nil {
		return err
	}
	if err := tx.Commit(opCtx); err != nil {
		return err
	}
	assets.WriteJSON(w, http.StatusOK, pqRedrawRowToView(updatedPQ))
	return nil
}
