package pool

import (
	"context"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

type patchTxOutcome struct {
	Question         PoolQuestionView
	Forked           bool
	SourceQuestionID string
	RetiredKeys      []string
}

func (s *Service) handlePatchQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qid := chi.URLParam(r, "id")
	if !validateID(qid) {
		return errBad("数据校验失败")
	}

	var payload updateQuestionPayload
	if err := s.bridge.DecodeStrictJSON(w, r, uploadBodyLimit, &payload); err != nil {
		return err
	}
	patch, err := parseUpdateQuestionPayload(payload)
	if err != nil {
		return err
	}

	expectedUpdatedAt := patch.ExpectedUpdatedAt
	if qExp := strings.TrimSpace(r.URL.Query().Get("expectedUpdatedAt")); qExp != "" {
		if _, ok := parseISOExpected(qExp); !ok {
			return errBad("数据校验失败")
		}
		if expectedUpdatedAt == "" {
			expectedUpdatedAt = qExp
		}
	}

	pre, err := s.q.GetQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, pre.OwnerID); err != nil {
		return err
	}

	targetQID := pre.ID
	if patch.EditMode == "fork_variant" {
		targetQID = uuid.NewString()
	}

	var uploadedKey *string
	if patch.InlineFigure != nil {
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		buf, _, ext, err := decodeInlineFigure(patch.InlineFigure.Data, poolFigureMaxBytes)
		if err != nil {
			return err
		}
		key := "questions/" + targetQID + "/figures/" + uuid.NewString() + "." + ext
		if s.store != nil {
			if err := s.store.Put(r.Context(), key, buf); err != nil {
				return err
			}
		}
		uploadedKey = &key
	}

	autoLocalEmbed := s.resolveAutoLocalEmbed(r.Context(), pre.OwnerID)

	outcome, err := withLockOrderRetry(r.Context(), func() (patchTxOutcome, error) {
		return s.runPatchTx(r.Context(), actor, pre.ID, targetQID, expectedUpdatedAt, patch, uploadedKey, autoLocalEmbed)
	})
	if err != nil {
		if uploadedKey != nil && s.store != nil {
			delCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			_ = s.store.Delete(delCtx, *uploadedKey)
			cancel()
		}
		return err
	}

	if len(outcome.RetiredKeys) > 0 {
		s.cleanupRetiredFigureKeys(outcome.RetiredKeys)
	}
	if counts, cerr := s.loadLiveUsageCounts(r.Context(), []string{outcome.Question.ID}); cerr == nil {
		outcome.Question.UsageCount = counts[outcome.Question.ID]
	}

	if err := s.projectOne(r.Context(), &outcome.Question, ""); err != nil {
		return err
	}
	resp := map[string]any{
		"question": outcome.Question,
		"forked":   outcome.Forked,
	}
	if outcome.Forked {
		resp["sourceQuestionId"] = outcome.SourceQuestionID
	}
	s.bridge.WriteJSON(w, http.StatusOK, resp)
	return nil
}

func (s *Service) runPatchTx(
	ctx context.Context,
	actor Actor,
	preID, targetQID, expectedUpdatedAt string,
	patch *parsedUpdateQuestion,
	uploadedKey *string,
	autoLocalEmbed bool,
) (patchTxOutcome, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return patchTxOutcome{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	lockedPapers := make(map[string]sqlcgen.LockPaperByIDRow)
	var rebindPaperBatches []sqlcgen.Batch
	var extraPaperID string

	if patch.EditMode == "errata" {
		prePaperIDs, err := qtx.ListLinkedPaperIDsForQuestion(ctx, preID)
		if err != nil {
			return patchTxOutcome{}, err
		}
		for _, pid := range sortedUnique(prePaperIDs) {
			pRow, err := qtx.LockPaperByID(ctx, pid)
			if err != nil {
				if db.IsNotFound(err) {
					continue
				}
				return patchTxOutcome{}, err
			}
			lockedPapers[pid] = pRow
		}
	} else if patch.RebindPaperItemID != "" {
		preItem, err := qtx.GetPaperItemByID(ctx, patch.RebindPaperItemID)
		if err == nil {
			if err := requireOwnerOrAdmin(actor, preItem.OwnerID); err != nil {
				return patchTxOutcome{}, err
			}
			extraPaperID = preItem.PaperID
			preBatches, err := qtx.BatchBatchesByPaperIDs(ctx, []string{extraPaperID})
			if err != nil {
				return patchTxOutcome{}, err
			}
			batchIDs := make([]string, len(preBatches))
			for i, b := range preBatches {
				batchIDs[i] = b.ID
			}
			if len(batchIDs) > 0 {
				if _, err := qtx.LockBatchesByIDs(ctx, sortedUnique(batchIDs)); err != nil {
					return patchTxOutcome{}, err
				}
			}
			pRow, err := qtx.LockPaperByID(ctx, extraPaperID)
			if err != nil {
				if db.IsNotFound(err) {
					return patchTxOutcome{}, errNotFound("记录不存在")
				}
				return patchTxOutcome{}, err
			}
			lockedPapers[extraPaperID] = pRow
			postBatches, err := qtx.BatchBatchesByPaperIDs(ctx, []string{extraPaperID})
			if err != nil {
				return patchTxOutcome{}, err
			}
			knownB := make(map[string]struct{}, len(batchIDs))
			for _, bid := range batchIDs {
				knownB[bid] = struct{}{}
			}
			for _, b := range postBatches {
				if _, ok := knownB[b.ID]; !ok {
					return patchTxOutcome{}, errConflict("试卷关联批次已变化，请刷新后重试。")
				}
				rebindPaperBatches = append(rebindPaperBatches, sqlcgen.Batch{
					ID: b.ID, PaperID: b.PaperID, Title: b.Title, Published: b.Published,
				})
			}
		}
	}

	live, err := qtx.LockQuestionByID(ctx, preID)
	if err != nil {
		if db.IsNotFound(err) {
			return patchTxOutcome{}, errNotFound("记录不存在")
		}
		return patchTxOutcome{}, err
	}
	if err := requireOwnerOrAdmin(actor, live.OwnerID); err != nil {
		return patchTxOutcome{}, err
	}
	if err := assertExpectedUpdatedAt(expectedUpdatedAt, live.UpdatedAt, "题库题目"); err != nil {
		return patchTxOutcome{}, err
	}

	if patch.EditMode == "errata" {
		postPaperIDs, err := qtx.ListLinkedPaperIDsForQuestion(ctx, live.ID)
		if err != nil {
			return patchTxOutcome{}, err
		}
		for _, pid := range postPaperIDs {
			if _, ok := lockedPapers[pid]; !ok {
				return patchTxOutcome{}, errLockOrderRetry
			}
		}
	}

	liveOpts := parseStructuredOptionsJSON(live.StructuredOptions)
	liveParts := parsePartsJSON(live.Parts)
	liveOptJSON := parseStringSliceJSON(live.OptionsJson)
	if err := validateSubFigureImageKeys(liveOpts, liveParts, patch.StructuredOptions, patch.Parts); err != nil {
		return patchTxOutcome{}, err
	}

	nextKind := live.Kind
	if patch.HasKind {
		nextKind = patch.Kind
	}
	nextParts := liveParts
	if patch.HasParts {
		nextParts = patch.Parts
	}
	nextDefaultMax := live.DefaultMaxScore
	if patch.HasDefaultMaxScore {
		nextDefaultMax = patch.DefaultMaxScore
	} else if patch.HasParts && len(nextParts) > 0 {
		nextDefaultMax = sumPartsMaxScore(nextParts)
	}
	if len(nextParts) > 0 && int(math.Round(sumPartsMaxScore(nextParts)*100)) != int(math.Round(nextDefaultMax*100)) {
		return patchTxOutcome{}, errBad("复合题总分必须等于各小问分值之和")
	}

	nextFigKey := live.FigureImageKey
	if patch.InlineFigureNull {
		nextFigKey = nil
	} else if uploadedKey != nil {
		nextFigKey = uploadedKey
	}
	nextFigKind, nextFigSVGRaw, nextFigTikz, nextFigCaption, nextFigMode, nextDiagSpec :=
		live.FigureKind, live.FigureSvg, live.FigureTikz, live.FigureCaption, live.FigureMode, live.DiagramSpec
	if patch.HasFigureKind {
		nextFigKind = patch.FigureKind
	}
	if uploadedKey != nil && (figurepolicy.VectorOnly(live.FigureKind) || figurepolicy.VectorOnly(nextFigKind)) {
		return patchTxOutcome{}, errBad("数理配图仅允许矢量图")
	}
	if figurepolicy.VectorOnly(live.FigureKind) && !figurepolicy.VectorOnly(nextFigKind) && len(collectQuestionFigureKeys(live.FigureImageKey, liveOpts, liveParts)) > 0 {
		return patchTxOutcome{}, errBad("请先清除原卷裁片")
	}
	if patch.HasFigureSvg {
		nextFigSVGRaw = patch.FigureSvg
	}
	if patch.HasFigureTikz {
		nextFigTikz = patch.FigureTikz
	}
	if patch.HasFigureCaption {
		nextFigCaption = patch.FigureCaption
	}
	if patch.HasFigureMode {
		nextFigMode = patch.FigureMode
	}
	if patch.HasDiagramSpec {
		nextDiagSpec = patch.DiagramSpec
	}
	nextKPs := parseStringSliceJSON(live.KnowledgePoints)
	if patch.HasKnowledgePoints {
		nextKPs = patch.KnowledgePoints
	}
	nextKPs, err = patch.topics(nextKPs)
	if err != nil {
		return patchTxOutcome{}, err
	}
	nextRubric := parseRubricJSON(live.Rubric)
	if patch.HasRubric {
		nextRubric = patch.Rubric
	}

	hasFig := (nextFigKey != nil && strings.TrimSpace(*nextFigKey) != "") ||
		SanitizeSVG(nextFigSVGRaw) != nil ||
		(nextFigTikz != nil && strings.TrimSpace(*nextFigTikz) != "") ||
		(nextFigKind != "" && nextFigKind != "none")
	resolvedOpts, resolvedOptJSON, resolvedLayout, err := resolvePatchOptionsInput(patchOptionsInput{
		NextKind: nextKind, HasPatchStructured: patch.HasStructuredOptions, PatchStructuredOptions: patch.StructuredOptions,
		HasPatchJSON: patch.HasOptionsJSON, PatchOptionsJSON: patch.OptionsJSON,
		HasPatchLayout: patch.HasOptionLayout, PatchOptionLayout: patch.OptionLayout,
		LiveStructuredOptions: liveOpts, LiveOptionsJSON: liveOptJSON, LiveOptionLayout: live.OptionLayout,
		HasFigure: hasFig,
	})
	if err != nil {
		return patchTxOutcome{}, err
	}

	if figurepolicy.ExposesPartCrop(partMedia(liveParts), partMedia(nextParts), collectQuestionFigureKeys(nil, resolvedOpts, nil)) {
		return patchTxOutcome{}, errBad("请先清除原卷裁片")
	}
	nextStem := live.StemLatex
	if patch.HasStemLatex {
		nextStem = patch.StemLatex
	}
	norm := normalizeQuestionContent(normalizeQuestionInput{
		Kind: nextKind, StemLatex: nextStem, OptionsJSON: resolvedOptJSON,
		StructuredOptions: resolvedOpts, OptionLayout: resolvedLayout, Parts: nextParts,
		FigureKind: nextFigKind, FigureSvg: nextFigSVGRaw, FigureTikz: nextFigTikz,
		FigureImageKey: nextFigKey, KnowledgePoints: nextKPs,
	})
	if err := validateNormalizedContent(norm); err != nil {
		return patchTxOutcome{}, err
	}

	nextPoolStatus, nextSubject, nextAns, nextAna, nextAnsSrc :=
		live.PoolStatus, live.Subject, live.AnswerLatex, live.AnalysisLatex, live.AnswerSource
	if patch.HasPoolStatus {
		nextPoolStatus = patch.PoolStatus
	}
	if patch.HasSubject {
		nextSubject = strings.TrimSpace(patch.Subject)
	}
	if patch.HasAnswerLatex {
		nextAns = patch.AnswerLatex
	}
	if patch.HasAnalysisLatex {
		nextAna = patch.AnalysisLatex
	}
	if patch.HasAnswerSource {
		nextAnsSrc = patch.AnswerSource
	}

	verifyErr := checkQuestionVerifyReadiness(
		norm.StemLatex, nextAna, nextFigKind, norm.OptionLayout,
		nextFigKey, norm.FigureSvg, nextFigTikz,
		hasNonNullJSONBytes(nextDiagSpec), norm.StructuredOptions, norm.Parts, true,
	)
	if patch.HasPoolStatus && patch.PoolStatus == "verified" {
		if verifyErr != "" {
			return patchTxOutcome{}, errConflict(verifyErr)
		}
		if patch.HasAnswerSource && (patch.AnswerSource == "ai_generated" || patch.AnswerSource == "ai_unverified") {
			return patchTxOutcome{}, errConflict("未确认的 AI 答案来源不可直接标记为已审入库，请先确认参考答案")
		}
		if needsTeacherAnswerSource(nextAnsSrc) {
			nextAnsSrc = "teacher"
		}
	} else if !patch.HasPoolStatus && (live.PoolStatus == "candidate" || live.PoolStatus == "incomplete") &&
		(nextAnsSrc == "teacher" || nextAnsSrc == "official") && verifyErr == "" {
		nextPoolStatus = "verified"
	}

	textChanged := norm.NormalizedText != live.NormalizedText
	fpChanged := norm.ContentFingerprint != live.ContentFingerprint
	nextEmbedLit, nextEmbedSpace := "", ""
	if textChanged && autoLocalEmbed {
		seed := norm.NormalizedText
		if seed == "" {
			seed = norm.StemLatex
		}
		nextEmbedLit = FormatVectorLiteral(LocalTextEmbedding1536(seed))
		nextEmbedSpace = LocalEmbeddingSpace
	}

	allTimes := []time.Time{live.UpdatedAt}
	for _, pRow := range lockedPapers {
		allTimes = append(allTimes, pRow.UpdatedAt)
	}
	stamp := nextUpdatedAt(s.nowFn, allTimes...)
	optJSONRaw := marshalJSONArray(norm.OptionsJSON)
	structOptsRaw := marshalJSONArray(norm.StructuredOptions)
	partsRaw := marshalJSONArray(norm.Parts)
	kpRaw := marshalJSONArray(nextKPs)
	rubricRaw := marshalJSONArray(nextRubric)

	if patch.EditMode == "fork_variant" {
		return s.execForkVariantTx(ctx, tx, qtx, actor, live, targetQID, patch.RebindPaperItemID, extraPaperID,
			lockedPapers, rebindPaperBatches, nextPoolStatus, nextSubject, nextKind, nextDefaultMax,
			norm, nextAns, nextAna, nextAnsSrc, nextFigKind, nextDiagSpec, nextFigTikz, nextFigCaption,
			nextFigKey, nextFigMode, optJSONRaw, structOptsRaw, partsRaw, kpRaw, rubricRaw,
			textChanged, autoLocalEmbed, nextEmbedLit, nextEmbedSpace, stamp, patch.classificationInput)
	}

	return s.execErrataTx(ctx, tx, qtx, live, liveOpts, liveParts, lockedPapers,
		nextPoolStatus, nextSubject, nextKind, nextDefaultMax, norm,
		nextAns, nextAna, nextAnsSrc, nextFigKind, nextDiagSpec, nextFigTikz, nextFigCaption,
		nextFigKey, nextFigMode, optJSONRaw, structOptsRaw, partsRaw, kpRaw, rubricRaw,
		textChanged, fpChanged, autoLocalEmbed, nextEmbedLit, nextEmbedSpace, stamp, patch.classificationInput)
}

func partMedia(parts []QuestionPart) []figurepolicy.PartMedia {
	media := make([]figurepolicy.PartMedia, len(parts))
	for i, part := range parts {
		media[i] = figurepolicy.PartMedia{
			ID: part.ID, Kind: part.FigureKind,
			Keys: collectQuestionFigureKeys(part.FigureImageKey, part.StructuredOptions, nil),
		}
	}
	return media
}
