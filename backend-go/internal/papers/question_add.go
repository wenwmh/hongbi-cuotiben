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
	QuestionID         *string               `json:"questionId"`
	QuestionVersion    *string               `json:"questionVersion"`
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
		if !validIDRe.MatchString(*req.QuestionID) || req.QuestionVersion == nil || len(*req.QuestionVersion) != 64 || req.MaxScore == nil {
			return errBadRequest("数据校验失败")
		}
		if err := validateScore(*req.MaxScore); err != nil {
			return err
		}
		saved, err := s.addPoolReferenceToPaper(r.Context(), actor, paperID, *req.QuestionID, *req.QuestionVersion, no, *req.MaxScore)
		if err != nil {
			return err
		}
		s.bridge.WriteJSON(w, http.StatusCreated, saved)
		return nil
	}

	// Mode B: Create new question in paper
	parts, rubric, kps, diagSpec, effMax, err := validateCreateDirectRequest(&req)
	if err != nil {
		return err
	}

	var uploadedFigKey, uploadedPoolFigKey, figSha string
	var uploadedExtra []string
	optKeyMap := make(map[string]string)
	optShaByKey := make(map[string]string)
	prefPoolID := uuid.NewString()

	cleanupKeys := func(keys []string) {
		if s.store == nil {
			return
		}
		for _, k := range keys {
			if k != "" {
				_ = s.store.Delete(context.Background(), k)
			}
		}
	}
	cleanupUploads := func() {
		cleanupKeys(append([]string{uploadedFigKey, uploadedPoolFigKey}, uploadedExtra...))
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
				sum := sha256.Sum256(raw)
				optShaByKey[k] = hex.EncodeToString(sum[:])
				uploadedExtra = append(uploadedExtra, k)
				optKeyMap[derefStr(oi.PartID)+"::"+okKey] = k
			}
		}
	}

	structOpts := append([]StructuredOption(nil), req.StructuredOptions...)
	if len(optKeyMap) > 0 && len(structOpts) == 0 && len(req.OptionsJson) > 0 {
		_, _, structOpts, _ = NormalizeChoiceOptions(req.Kind, req.StemLatex, req.OptionsJson, nil, req.OptionLayout, true)
	}
	for i := range structOpts {
		if uk, ok := optKeyMap["::"+strings.ToUpper(strings.TrimSpace(structOpts[i].Key))]; ok {
			kCopy := uk
			structOpts[i].FigureImageKey = &kCopy
		}
	}
	for pi := range parts {
		for oi := range parts[pi].StructuredOptions {
			if uk, ok := optKeyMap[parts[pi].ID+"::"+strings.ToUpper(strings.TrimSpace(parts[pi].StructuredOptions[oi].Key))]; ok {
				kCopy := uk
				parts[pi].StructuredOptions[oi].FigureImageKey = &kCopy
			}
		}
	}
	cleanSvg := SanitizeSVG(req.FigureSvg)
	hasFig := uploadedFigKey != "" || cleanSvg != nil || derefStr(req.FigureTikz) != "" || req.FigureKind != "none"
	normStem, normOptsJSON, normStructOpts, normLayout := NormalizeChoiceOptions(req.Kind, req.StemLatex, req.OptionsJson, structOpts, req.OptionLayout, hasFig)
	normText := buildNormalizedSearchText(normStem, normOptsJSON, normStructOpts, parts, kps)
	fp := ComputeQuestionFingerprint(req.Kind, normStem, normStructOpts, normOptsJSON, parts)
	autoEmbed := s.autoLocalEmbedEnabled(r.Context(), actor.ID)
	embVec, embSpace := "", ""
	if autoEmbed {
		embVec = LocalTextEmbeddingVectorLiteral(normText)
		embSpace = LocalEmbeddingSpace
	}
	poolFig := strPtr(uploadedPoolFigKey)
	if poolFig == nil {
		poolFig = strPtr(uploadedFigKey)
	}
	probe := directFigureProbe{
		figImgKey: poolFig, figSvg: cleanSvg, figTikz: req.FigureTikz, figSha: figSha,
		structOpts: normStructOpts, parts: parts, optShaByKey: optShaByKey,
	}

	type createOutcome struct {
		view       PaperQuestionView
		unusedKeys []string
	}
	out, err := withLockOrderRetry(r.Context(), func() (createOutcome, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return createOutcome{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		livePaper, err := qtx.LockPaperByID(r.Context(), paperID)
		if err != nil {
			if db.IsNotFound(err) {
				return createOutcome{}, errNotFound("记录不存在")
			}
			return createOutcome{}, err
		}
		if err := checkOwner(actor, livePaper.OwnerID); err != nil {
			return createOutcome{}, err
		}
		if livePaper.Status != "done" {
			return createOutcome{}, errConflict("试卷尚未完成")
		}

		// Lock candidate verified questions by fingerprint in COLLATE "C" order (table 3) BEFORE paper_items (6) & paper_questions (7).
		var lockedCands []sqlcgen.LockQuestionsByIDsRow
		if fp != "" {
			cands, err := qtx.ListVerifiedQuestionsByFingerprint(r.Context(), sqlcgen.ListVerifiedQuestionsByFingerprintParams{
				OwnerID: livePaper.OwnerID, ContentFingerprint: fp,
			})
			if err != nil {
				return createOutcome{}, err
			}
			if len(cands) > 0 {
				ids := make([]string, len(cands))
				for i, c := range cands {
					ids[i] = c.ID
				}
				lockedCands, err = qtx.LockQuestionsByIDs(r.Context(), uniqueNonEmptySorted(ids))
				if err != nil {
					return createOutcome{}, err
				}
			}
		}
		// Pre-lock full paper paper_items (6) -> paper_questions (7) in COLLATE "C" order for natural-order reindexing.
		if _, err := qtx.LockPaperItemsByPaper(r.Context(), sqlcgen.LockPaperItemsByPaperParams{PaperID: livePaper.ID, Column2: ""}); err != nil {
			return createOutcome{}, err
		}
		existingPQs, err := qtx.LockPaperQuestionsByPaper(r.Context(), sqlcgen.LockPaperQuestionsByPaperParams{PaperID: livePaper.ID, Column2: ""})
		if err != nil {
			return createOutcome{}, err
		}
		maxOrder := int32(-1)
		for _, pq := range existingPQs {
			if NormalizeQuestionNo(pq.No) == NormalizeQuestionNo(no) {
				return createOutcome{}, errConflict("题号重复")
			}
			if pq.OrderIndex > maxOrder {
				maxOrder = pq.OrderIndex
			}
		}

		stamp := nextUpdatedAt(s.now(), livePaper.UpdatedAt)
		matched, err := matchDirectPoolCandidateTx(r.Context(), qtx, s.store, livePaper.OwnerID, fp, req.AnswerLatex, req.AnalysisLatex, parts, probe, lockedCands, stamp)
		if err != nil {
			return createOutcome{}, err
		}

		var savedView PaperQuestionView
		var unused []string
		if matched != nil {
			kept := make(map[string]bool)
			for _, k := range collectFigureKeys(matched.FigureImageKey, parseStructuredOptions(matched.StructuredOptions), parseQuestionParts(matched.Parts)) {
				kept[k] = true
			}
			for _, k := range append([]string{uploadedFigKey, uploadedPoolFigKey}, uploadedExtra...) {
				if k != "" && !kept[k] {
					unused = append(unused, k)
				}
			}
			slotMax, slotOver, err := resolveCompositeSlotScores(parseQuestionParts(matched.Parts), matched.DefaultMaxScore, &effMax, nil)
			if err != nil {
				return createOutcome{}, err
			}
			savedView, err = writeSlotTx(r.Context(), qtx, livePaper.ID, livePaper.OwnerID, *matched, no, maxOrder+1, slotMax, slotOver, matched.FigureImageKey, stamp)
			if err != nil {
				return createOutcome{}, err
			}
		} else {
			poolStatus := "verified"
			if livePaper.SourceKind == "draft" {
				poolStatus = "candidate"
			}
			createdPool, err := qtx.UpsertQuestion(r.Context(), sqlcgen.UpsertQuestionParams{
				ID: prefPoolID, OwnerID: livePaper.OwnerID, PoolStatus: poolStatus, Subject: livePaper.Subject,
				Kind: req.Kind, DefaultMaxScore: effMax, StemLatex: normStem,
				OptionsJson: mustJSON(normOptsJSON), StructuredOptions: mustJSON(normStructOpts), OptionLayout: normLayout,
				Parts: mustJSON(parts), AnswerLatex: req.AnswerLatex, AnalysisLatex: req.AnalysisLatex,
				AnswerSource: req.AnswerSource, FigureKind: req.FigureKind, DiagramSpec: diagSpec,
				FigureSvg: cleanSvg, FigureTikz: req.FigureTikz, FigureCaption: req.FigureCaption,
				FigureImageKey: poolFig, FigureMode: req.FigureMode, KnowledgePoints: mustJSON(kps),
				Rubric: mustJSON(rubric), ContentFingerprint: fp, VariantOfID: nil,
				UsageCount: 1, NormalizedText: normText, Column28: embVec, EmbeddingSpace: embSpace,
				CreatedAt: stamp, UpdatedAt: stamp, Column32: false,
			})
			if err != nil {
				return createOutcome{}, err
			}
			slotFig := strPtr(uploadedFigKey)
			if slotFig == nil {
				slotFig = createdPool.FigureImageKey
			}
			savedView, err = writeSlotFromUpsertedTx(r.Context(), qtx, livePaper.ID, livePaper.OwnerID, createdPool, no, maxOrder+1, effMax, nil, slotFig, embVec, stamp)
			if err != nil {
				return createOutcome{}, err
			}
			if err := s.enqueueIndexVectorsTx(r.Context(), tx, []string{createdPool.ID}, livePaper.ID, livePaper.OwnerID); err != nil {
				return createOutcome{}, err
			}
		}

		if err := reindexNaturalOrderIfApplicableTx(r.Context(), qtx, livePaper.ID, stamp, &savedView); err != nil {
			return createOutcome{}, err
		}
		finalPQs, err := qtx.ListPaperQuestionsByPaperID(r.Context(), livePaper.ID)
		if err != nil {
			return createOutcome{}, err
		}
		if err := qtx.UpdatePaperFullLatex(r.Context(), sqlcgen.UpdatePaperFullLatexParams{
			ID: livePaper.ID, FullLatex: renderPaperFullLatex(livePaper.Title, finalPQs), UpdatedAt: stamp,
		}); err != nil {
			return createOutcome{}, err
		}
		if err := tx.Commit(r.Context()); err != nil {
			return createOutcome{}, err
		}
		return createOutcome{view: savedView, unusedKeys: unused}, nil
	})
	if err != nil {
		cleanupUploads()
		return err
	}
	cleanupKeys(out.unusedKeys)
	s.bridge.WriteJSON(w, http.StatusCreated, out.view)
	return nil
}
