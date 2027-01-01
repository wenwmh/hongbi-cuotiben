package pool

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

func (s *Service) handleCreateQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var payload createQuestionPayload
	if err := s.bridge.DecodeStrictJSON(w, r, uploadBodyLimit, &payload); err != nil {
		return err
	}
	fields, err := parseCreateQuestionPayload(payload)
	if err != nil {
		return err
	}
	fields.KnowledgePoints, err = payload.topics(fields.KnowledgePoints)
	if err != nil {
		return err
	}
	if err := validateSubFigureImageKeys(nil, nil, fields.StructuredOptions, fields.Parts); err != nil {
		return err
	}
	if len(fields.Parts) > 0 && fields.HasDefaultScore {
		if int(math.Round(fields.DefaultMaxScore*100)) != int(math.Round(sumPartsMaxScore(fields.Parts)*100)) {
			return errBad("复合题总分必须等于各小问分值之和")
		}
	}
	resolvedDefaultMax := alignCompositeMaxScore(fields.Parts, 5)
	if fields.HasDefaultScore {
		resolvedDefaultMax = fields.DefaultMaxScore
	}

	qid := uuid.NewString()
	var uploadedKey *string
	var decodedBuf []byte
	var figBytesSHA string
	if fields.InlineFigure != nil {
		if figurepolicy.VectorOnly(fields.FigureKind) {
			return errBad("数理配图仅允许矢量图")
		}
		if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
			return err
		}
		buf, _, ext, err := decodeInlineFigure(fields.InlineFigure.Data, poolFigureMaxBytes)
		if err != nil {
			return err
		}
		key := "questions/" + qid + "/figures/" + uuid.NewString() + "." + ext
		uploadedKey = &key
		decodedBuf = buf
		figBytesSHA = sha256HexBytes(buf)
	}

	norm := normalizeQuestionContent(normalizeQuestionInput{
		Kind: fields.Kind, StemLatex: fields.StemLatex, OptionsJSON: fields.OptionsJSON,
		StructuredOptions: fields.StructuredOptions, OptionLayout: fields.OptionLayout,
		Parts: fields.Parts, FigureKind: fields.FigureKind, FigureSvg: fields.FigureSvg,
		FigureTikz: fields.FigureTikz, FigureImageKey: uploadedKey, KnowledgePoints: fields.KnowledgePoints,
	})
	if err := validateNormalizedContent(norm); err != nil {
		return err
	}
	resolvedStatus, err := resolveCreatedPoolStatus(
		fields.HasPoolStatus, fields.PoolStatus, fields.AnswerSource,
		norm.StemLatex, fields.AnalysisLatex, fields.FigureKind, norm.OptionLayout,
		uploadedKey, norm.FigureSvg, fields.FigureTikz,
		hasNonNullJSONBytes(fields.DiagramSpec), norm.StructuredOptions, norm.Parts,
	)
	if err != nil {
		return err
	}
	fields.PoolStatus = resolvedStatus

	findMatching := func(ctx context.Context, q *sqlcgen.Queries) (*PoolQuestionView, error) {
		rows, err := q.ListQuestionsByOwnerFingerprint(ctx, sqlcgen.ListQuestionsByOwnerFingerprintParams{
			OwnerID:            actor.ID,
			ContentFingerprint: norm.ContentFingerprint,
		})
		if err != nil {
			return nil, err
		}
		for _, cand := range rows {
			if cand.PoolStatus == "incomplete" {
				continue
			}
			if fields.PoolStatus == "verified" && cand.PoolStatus != "verified" {
				continue
			}
			candParts := parsePartsJSON(cand.Parts)
			if !SameQuestionSolution(cand.AnswerLatex, cand.AnalysisLatex, candParts, fields.AnswerLatex, fields.AnalysisLatex, fields.Parts) {
				continue
			}
			candOpts := parseStructuredOptionsJSON(cand.StructuredOptions)
			if isQuestionFigureMatching(
				ctx, s.store,
				cand.FigureImageKey, cand.FigureSvg, cand.FigureTikz, candOpts, candParts,
				uploadedKey, norm.FigureSvg, fields.FigureTikz, figBytesSHA, norm.StructuredOptions, norm.Parts,
			) {
				v := buildPoolQuestionView(poolQuestionRowFields{
					ID: cand.ID, OwnerID: cand.OwnerID, PoolStatus: cand.PoolStatus, Subject: cand.Subject,
					Kind: cand.Kind, DefaultMaxScore: cand.DefaultMaxScore, StemLatex: cand.StemLatex,
					OptionsJson: cand.OptionsJson, StructuredOptions: cand.StructuredOptions,
					OptionLayout: cand.OptionLayout, Parts: cand.Parts, AnswerLatex: cand.AnswerLatex,
					AnalysisLatex: cand.AnalysisLatex, AnswerSource: cand.AnswerSource,
					FigureKind: cand.FigureKind, DiagramSpec: cand.DiagramSpec, FigureSvg: cand.FigureSvg,
					FigureTikz: cand.FigureTikz, FigureCaption: cand.FigureCaption,
					FigureImageKey: cand.FigureImageKey, FigureMode: cand.FigureMode,
					KnowledgePoints: cand.KnowledgePoints, Rubric: cand.Rubric,
					ContentFingerprint: cand.ContentFingerprint, VariantOfID: cand.VariantOfID,
					UsageCount: cand.UsageCount, NormalizedText: cand.NormalizedText,
					HasEmbedding: cand.HasEmbedding, EmbeddingSpace: cand.EmbeddingSpace,
					CreatedAt: cand.CreatedAt, UpdatedAt: cand.UpdatedAt,
				}, 0, false)
				return &v, nil
			}
		}
		return nil, nil
	}

	dedupFP := ""
	if fields.Deduplicate && norm.ContentFingerprint != "" {
		dedupFP = norm.ContentFingerprint
		if match, err := findMatching(r.Context(), s.q); err != nil {
			return err
		} else if match != nil {
			if err := s.projectOne(r.Context(), match, ""); err != nil {
				return err
			}
			s.bridge.WriteJSON(w, http.StatusOK, map[string]any{
				"question":        *match,
				"questionVersion": questionVersion(*match),
				"reused":          true,
			})
			return nil
		}
	}

	autoLocalEmbed := s.resolveAutoLocalEmbed(r.Context(), actor.ID)
	if uploadedKey != nil && len(decodedBuf) > 0 && s.store != nil {
		if err := s.store.Put(r.Context(), *uploadedKey, decodedBuf); err != nil {
			return err
		}
	}

	cleanupUploaded := func() {
		if uploadedKey != nil && s.store != nil {
			delCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			_ = s.store.Delete(delCtx, *uploadedKey)
			cancel()
		}
	}

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		cleanupUploaded()
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	if dedupFP != "" {
		lockKey, _ := json.Marshal([]string{"questions", actor.ID, dedupFP})
		if err := qtx.LockQuestionFingerprint(r.Context(), string(lockKey)); err != nil {
			cleanupUploaded()
			return err
		}
		if match, err := findMatching(r.Context(), qtx); err != nil {
			cleanupUploaded()
			return err
		} else if match != nil {
			_ = tx.Commit(r.Context())
			cleanupUploaded()
			if err := s.projectOne(r.Context(), match, ""); err != nil {
				return err
			}
			s.bridge.WriteJSON(w, http.StatusOK, map[string]any{
				"question":        *match,
				"questionVersion": questionVersion(*match),
				"reused":          true,
			})
			return nil
		}
	}

	if fields.VariantOfID != nil {
		parent, err := qtx.LockQuestionOwnerKeyShare(r.Context(), *fields.VariantOfID)
		if err != nil {
			cleanupUploaded()
			if db.IsNotFound(err) {
				return errNotFound("记录不存在")
			}
			return err
		}
		if parent.OwnerID != actor.ID {
			cleanupUploaded()
			return errForbidden("没有权限")
		}
	}

	embedLit, embedSpace := "", ""
	if autoLocalEmbed {
		seed := norm.NormalizedText
		if seed == "" {
			seed = norm.StemLatex
		}
		embedLit = FormatVectorLiteral(LocalTextEmbedding1536(seed))
		embedSpace = LocalEmbeddingSpace
	}

	at := s.nowFn().UTC().Truncate(time.Millisecond)
	inserted, err := qtx.InsertQuestion(r.Context(), sqlcgen.InsertQuestionParams{
		ID: qid, OwnerID: actor.ID, PoolStatus: fields.PoolStatus, Subject: strings.TrimSpace(fields.Subject),
		Kind: fields.Kind, DefaultMaxScore: resolvedDefaultMax, StemLatex: norm.StemLatex,
		OptionsJson: marshalJSONArray(norm.OptionsJSON), StructuredOptions: marshalJSONArray(norm.StructuredOptions),
		OptionLayout: norm.OptionLayout, Parts: marshalJSONArray(norm.Parts),
		AnswerLatex: fields.AnswerLatex, AnalysisLatex: fields.AnalysisLatex, AnswerSource: fields.AnswerSource,
		FigureKind: fields.FigureKind, DiagramSpec: fields.DiagramSpec, FigureSvg: norm.FigureSvg,
		FigureTikz: fields.FigureTikz, FigureCaption: fields.FigureCaption, FigureImageKey: uploadedKey,
		FigureMode: fields.FigureMode, KnowledgePoints: marshalJSONArray(fields.KnowledgePoints),
		Rubric: marshalJSONArray(fields.Rubric), ContentFingerprint: norm.ContentFingerprint,
		VariantOfID: fields.VariantOfID, UsageCount: 0, NormalizedText: norm.NormalizedText,
		Column28: embedLit, EmbeddingSpace: embedSpace, CreatedAt: at, UpdatedAt: at,
	})
	if err != nil {
		cleanupUploaded()
		if db.IsForeignKeyViolation(err) {
			return errConflict("关联原题不存在或已变更")
		}
		return err
	}

	if err := payload.save(r.Context(), tx, qid, qid, nil); err != nil {
		cleanupUploaded()
		return err
	}
	if err := s.enqueueIndexVectorsTx(r.Context(), tx, actor.ID, []string{qid}); err != nil {
		cleanupUploaded()
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		cleanupUploaded()
		return err
	}

	view := buildPoolQuestionView(poolQuestionRowFields{
		ID: inserted.ID, OwnerID: inserted.OwnerID, PoolStatus: inserted.PoolStatus, Subject: inserted.Subject,
		Kind: inserted.Kind, DefaultMaxScore: inserted.DefaultMaxScore, StemLatex: inserted.StemLatex,
		OptionsJson: inserted.OptionsJson, StructuredOptions: inserted.StructuredOptions,
		OptionLayout: inserted.OptionLayout, Parts: inserted.Parts, AnswerLatex: inserted.AnswerLatex,
		AnalysisLatex: inserted.AnalysisLatex, AnswerSource: inserted.AnswerSource,
		FigureKind: inserted.FigureKind, DiagramSpec: inserted.DiagramSpec, FigureSvg: inserted.FigureSvg,
		FigureTikz: inserted.FigureTikz, FigureCaption: inserted.FigureCaption,
		FigureImageKey: inserted.FigureImageKey, FigureMode: inserted.FigureMode,
		KnowledgePoints: inserted.KnowledgePoints, Rubric: inserted.Rubric,
		ContentFingerprint: inserted.ContentFingerprint, VariantOfID: inserted.VariantOfID,
		UsageCount: inserted.UsageCount, NormalizedText: inserted.NormalizedText,
		HasEmbedding: inserted.HasEmbedding, EmbeddingSpace: inserted.EmbeddingSpace,
		CreatedAt: inserted.CreatedAt, UpdatedAt: inserted.UpdatedAt,
	}, 0, true)

	if err := s.projectOne(r.Context(), &view, ""); err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusCreated, map[string]any{
		"question":        view,
		"questionVersion": questionVersion(view),
		"reused":          false,
	})
	return nil
}
