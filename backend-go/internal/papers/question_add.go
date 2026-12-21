package papers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type inlineImageInput struct {
	Mime string `json:"mime"`
	Data string `json:"data"`
}

type inlineOptImageInput struct {
	OptionKey string  `json:"optionKey"`
	PartID    *string `json:"partId"`
	Mime      string  `json:"mime"`
	Data      string  `json:"data"`
}

type createPaperQuestionRequest struct {
	// Zero-copy pool reference mode
	QuestionID      *string `json:"questionId"`
	QuestionVersion *string `json:"questionVersion"`
	// Direct create mode
	No                 string                `json:"no"`
	Kind               string                `json:"kind"`
	MaxScore           *float64              `json:"maxScore"`
	StemLatex          string                `json:"stemLatex"`
	OptionsJson        []string              `json:"optionsJson"`
	StructuredOptions  []StructuredOption    `json:"structuredOptions"`
	OptionLayout       string                `json:"optionLayout"`
	Parts              []QuestionPart        `json:"parts"`
	AnswerLatex        string                `json:"answerLatex"`
	AnalysisLatex      string                `json:"analysisLatex"`
	AnswerSource       string                `json:"answerSource"`
	FigureKind         string                `json:"figureKind"`
	DiagramSpec        json.RawMessage       `json:"diagramSpec"`
	FigureSvg          *string               `json:"figureSvg"`
	FigureTikz         *string               `json:"figureTikz"`
	FigureCaption      *string               `json:"figureCaption"`
	FigureMode         string                `json:"figureMode"`
	KnowledgePoints    []string              `json:"knowledgePoints"`
	Rubric             []RubricItem          `json:"rubric"`
	FigureImage        *inlineImageInput     `json:"figureImage"`
	OptionFigureImages []inlineOptImageInput `json:"optionFigureImages"`
}

func (s *Service) handleCreatePaperQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	paperID, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req createPaperQuestionRequest
	if err := s.bridge.DecodeStrictJSON(w, r, legacyUploadJSONBodyLimit, &req); err != nil {
		return err
	}
	no := strings.TrimSpace(req.No)
	if no == "" || len([]rune(no)) > 64 || strings.ContainsRune(no, 0) {
		return errBadRequest("数据校验失败")
	}

	// Mode A: Zero-copy pool question reference
	if req.QuestionID != nil {
		if req.QuestionVersion == nil || len(*req.QuestionVersion) != 64 || req.MaxScore == nil {
			return errBadRequest("数据校验失败")
		}
		saved, err := s.addPoolReferenceToPaper(r.Context(), actor, paperID, *req.QuestionID, *req.QuestionVersion, no, *req.MaxScore)
		if err != nil {
			return err
		}
		s.bridge.WriteJSON(w, http.StatusCreated, saved)
		return nil
	}

	// Mode B: Create new question in paper
	if strings.TrimSpace(req.StemLatex) == "" || strings.ContainsRune(req.StemLatex, 0) {
		return errBadRequest("数据校验失败")
	}
	if req.Kind == "" {
		req.Kind = "written"
	}
	if !isValidQuestionKind(req.Kind) {
		return errBadRequest("数据校验失败")
	}
	if len(req.Parts) > 0 && req.MaxScore != nil {
		if roundCents(*req.MaxScore) != roundCents(sumPartsMaxScore(req.Parts)) {
			return errBadRequest("复合题总分必须等于各小问分值之和")
		}
	}
	effMax := 5.0
	if req.MaxScore != nil {
		effMax = *req.MaxScore
	} else {
		effMax = alignCompositeMaxScore(req.Parts, 5.0)
	}

	var uploadedFigKey, uploadedPoolFigKey, figSha string
	var uploadedExtra []string
	optKeyMap := make(map[string]string)
	prefPoolID := uuid.NewString()

	cleanupUploads := func() {
		if s.store == nil {
			return
		}
		for _, k := range append([]string{uploadedFigKey, uploadedPoolFigKey}, uploadedExtra...) {
			if k != "" {
				_ = s.store.Delete(context.Background(), k)
			}
		}
	}
	if req.FigureImage != nil || len(req.OptionFigureImages) > 0 {
		if _, err := s.readPaper(r.Context(), actor, paperID); err != nil {
			return err
		}
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		if s.store != nil {
			if req.FigureImage != nil {
				raw, ext, err := decodeInlineImage(req.FigureImage.Data)
				if err != nil {
					return err
				}
				uploadedFigKey = fmt.Sprintf("papers/%s/figures/photo-%s.%s", paperID, uuid.NewString(), ext)
				uploadedPoolFigKey = fmt.Sprintf("questions/%s/figures/photo-%s.%s", prefPoolID, uuid.NewString(), ext)
				sum := sha256.Sum256(raw)
				figSha = hex.EncodeToString(sum[:])
				if err := s.store.Put(r.Context(), uploadedFigKey, raw); err != nil {
					cleanupUploads()
					return err
				}
				if err := s.store.Put(r.Context(), uploadedPoolFigKey, raw); err != nil {
					cleanupUploads()
					return err
				}
			}
			for _, oi := range req.OptionFigureImages {
				raw, ext, err := decodeInlineImage(oi.Data)
				if err != nil {
					cleanupUploads()
					return err
				}
				okKey := strings.ToUpper(strings.TrimSpace(oi.OptionKey))
				k := fmt.Sprintf("questions/%s/figures/opt-%s-%s.%s", prefPoolID, okKey, uuid.NewString(), ext)
				if err := s.store.Put(r.Context(), k, raw); err != nil {
					cleanupUploads()
					return err
				}
				uploadedExtra = append(uploadedExtra, k)
				optKeyMap[derefStr(oi.PartID)+"::"+okKey] = k
			}
		}
	}

	autoEmbed := s.autoLocalEmbedEnabled(r.Context(), actor.ID)
	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		cleanupUploads()
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	livePaper, err := qtx.LockPaperByID(r.Context(), paperID)
	if err != nil {
		cleanupUploads()
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, livePaper.OwnerID); err != nil {
		cleanupUploads()
		return err
	}
	if livePaper.Status != "done" {
		cleanupUploads()
		return errConflict("试卷尚未完成")
	}
	existingPQs, err := qtx.ListPaperQuestionsByPaperID(r.Context(), livePaper.ID)
	if err != nil {
		cleanupUploads()
		return err
	}
	maxOrder := int32(-1)
	for _, pq := range existingPQs {
		if NormalizeQuestionNo(pq.No) == NormalizeQuestionNo(no) {
			cleanupUploads()
			return errConflict("题号重复")
		}
		if pq.OrderIndex > maxOrder {
			maxOrder = pq.OrderIndex
		}
	}

	structOpts := req.StructuredOptions
	for i := range structOpts {
		if uk, ok := optKeyMap["::"+strings.ToUpper(strings.TrimSpace(structOpts[i].Key))]; ok {
			structOpts[i].FigureImageKey = &uk
		}
	}
	parts := req.Parts
	for pi := range parts {
		for oi := range parts[pi].StructuredOptions {
			if uk, ok := optKeyMap[parts[pi].ID+"::"+strings.ToUpper(strings.TrimSpace(parts[pi].StructuredOptions[oi].Key))]; ok {
				parts[pi].StructuredOptions[oi].FigureImageKey = &uk
			}
		}
	}
	cleanSvg := SanitizeSVG(req.FigureSvg)
	hasFig := uploadedFigKey != "" || cleanSvg != nil || derefStr(req.FigureTikz) != "" || (req.FigureKind != "" && req.FigureKind != "none")
	normStem, normOptsJSON, normStructOpts, normLayout := NormalizeChoiceOptions(req.Kind, req.StemLatex, req.OptionsJson, structOpts, req.OptionLayout, hasFig)
	normText := buildNormalizedSearchText(normStem, normOptsJSON, normStructOpts, parts, req.KnowledgePoints)
	fp := ComputeQuestionFingerprint(req.Kind, normStem, normStructOpts, normOptsJSON, parts)
	embVec, embSpace := "", ""
	if autoEmbed {
		embVec = LocalTextEmbeddingVectorLiteral(normText)
		embSpace = LocalEmbeddingSpace
	}

	stamp := nextUpdatedAt(s.now(), livePaper.UpdatedAt)
	poolStatus := "verified"
	if livePaper.SourceKind == "draft" {
		poolStatus = "candidate"
	}
	poolFig := strPtr(uploadedPoolFigKey)
	if poolFig == nil {
		poolFig = strPtr(uploadedFigKey)
	}
	ansSrc := req.AnswerSource
	if ansSrc == "" {
		ansSrc = "none"
	}
	figKind := req.FigureKind
	if figKind == "" {
		figKind = "none"
	}
	figMode := req.FigureMode
	if figMode == "" {
		figMode = "auto"
	}
	_ = figSha

	createdPool, err := qtx.UpsertQuestion(r.Context(), sqlcgen.UpsertQuestionParams{
		ID: prefPoolID, OwnerID: livePaper.OwnerID, PoolStatus: poolStatus, Subject: livePaper.Subject,
		Kind: req.Kind, DefaultMaxScore: effMax, StemLatex: normStem,
		OptionsJson: mustJSON(normOptsJSON), StructuredOptions: mustJSON(normStructOpts), OptionLayout: normLayout,
		Parts: mustJSON(parts), AnswerLatex: req.AnswerLatex, AnalysisLatex: req.AnalysisLatex,
		AnswerSource: ansSrc, FigureKind: figKind, DiagramSpec: normalizeDiagramSpec(req.DiagramSpec),
		FigureSvg: cleanSvg, FigureTikz: req.FigureTikz, FigureCaption: req.FigureCaption,
		FigureImageKey: poolFig, FigureMode: figMode, KnowledgePoints: mustJSON(nonNilStrings(req.KnowledgePoints)),
		Rubric: mustJSON(nonNilRubric(req.Rubric)), ContentFingerprint: fp, VariantOfID: nil,
		UsageCount: 1, NormalizedText: normText, Column28: embVec, EmbeddingSpace: embSpace,
		CreatedAt: stamp, UpdatedAt: stamp, Column32: false,
	})
	if err != nil {
		cleanupUploads()
		return err
	}

	slotFig := strPtr(uploadedFigKey)
	if slotFig == nil {
		slotFig = createdPool.FigureImageKey
	}
	savedView, err := writeSlotFromUpsertedTx(r.Context(), qtx, livePaper.ID, livePaper.OwnerID, createdPool, no, maxOrder+1, effMax, nil, slotFig, embVec, stamp)
	if err != nil {
		cleanupUploads()
		return err
	}
	if err := reindexNaturalOrderIfApplicableTx(r.Context(), qtx, livePaper.ID, stamp, &savedView); err != nil {
		cleanupUploads()
		return err
	}
	finalPQs, err := qtx.ListPaperQuestionsByPaperID(r.Context(), livePaper.ID)
	if err != nil {
		cleanupUploads()
		return err
	}
	if err := qtx.UpdatePaperFullLatex(r.Context(), sqlcgen.UpdatePaperFullLatexParams{
		ID: livePaper.ID, FullLatex: renderPaperFullLatex(livePaper.Title, finalPQs), UpdatedAt: stamp,
	}); err != nil {
		cleanupUploads()
		return err
	}
	if err := s.enqueueIndexVectorsTx(r.Context(), tx, []string{createdPool.ID}, livePaper.ID, livePaper.OwnerID); err != nil {
		cleanupUploads()
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		cleanupUploads()
		return err
	}
	s.bridge.WriteJSON(w, http.StatusCreated, savedView)
	return nil
}

func (s *Service) addPoolReferenceToPaper(
	ctx context.Context, actor Actor, paperID, questionID, expectedVersion, no string, maxScore float64,
) (PaperQuestionView, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return PaperQuestionView{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	livePaper, err := qtx.LockPaperByID(ctx, paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return PaperQuestionView{}, errNotFound("记录不存在")
		}
		return PaperQuestionView{}, err
	}
	if err := checkOwner(actor, livePaper.OwnerID); err != nil {
		return PaperQuestionView{}, err
	}
	if livePaper.Status != "done" {
		return PaperQuestionView{}, errConflict("试卷尚未完成")
	}
	lockedQs, err := qtx.LockQuestionsByIDs(ctx, []string{questionID})
	if err != nil {
		return PaperQuestionView{}, err
	}
	if len(lockedQs) == 0 {
		return PaperQuestionView{}, errPrecondition("题库题目已删除，请重新核对原稿", nil)
	}
	q := lockedQs[0]
	if q.OwnerID != actor.ID || livePaper.OwnerID != actor.ID {
		return PaperQuestionView{}, errForbidden("没有权限")
	}
	if q.PoolStatus != "verified" {
		return PaperQuestionView{}, errPrecondition("题库题目已不可用，请重新核对原稿", nil)
	}
	if expectedVersion != "" && computeQuestionVersion(q) != expectedVersion {
		return PaperQuestionView{}, errPrecondition("题库题目内容已变化，请重新核对原稿", nil)
	}
	existingPQs, err := qtx.ListPaperQuestionsByPaperID(ctx, livePaper.ID)
	if err != nil {
		return PaperQuestionView{}, err
	}
	maxOrder := int32(-1)
	for _, pq := range existingPQs {
		if NormalizeQuestionNo(pq.No) == NormalizeQuestionNo(no) {
			return PaperQuestionView{}, errConflict("题号重复")
		}
		if pq.OrderIndex > maxOrder {
			maxOrder = pq.OrderIndex
		}
	}
	slotMax, slotOver, err := resolveCompositeSlotScores(parseQuestionParts(q.Parts), q.DefaultMaxScore, &maxScore, nil)
	if err != nil {
		return PaperQuestionView{}, err
	}
	stamp := nextUpdatedAt(s.now(), livePaper.UpdatedAt, q.UpdatedAt)
	savedView, err := writeSlotTx(ctx, qtx, livePaper.ID, livePaper.OwnerID, q, no, maxOrder+1, slotMax, slotOver, q.FigureImageKey, stamp)
	if err != nil {
		return PaperQuestionView{}, err
	}
	if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
		ID: q.ID, UsageCount: q.UsageCount + 1, UpdatedAt: stamp,
	}); err != nil {
		return PaperQuestionView{}, err
	}
	if err := reindexNaturalOrderIfApplicableTx(ctx, qtx, livePaper.ID, stamp, &savedView); err != nil {
		return PaperQuestionView{}, err
	}
	finalPQs, err := qtx.ListPaperQuestionsByPaperID(ctx, livePaper.ID)
	if err != nil {
		return PaperQuestionView{}, err
	}
	if err := qtx.UpdatePaperFullLatex(ctx, sqlcgen.UpdatePaperFullLatexParams{
		ID: livePaper.ID, FullLatex: renderPaperFullLatex(livePaper.Title, finalPQs), UpdatedAt: stamp,
	}); err != nil {
		return PaperQuestionView{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return PaperQuestionView{}, err
	}
	return savedView, nil
}
