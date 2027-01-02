package pool

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

func (s *Service) importArchive(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	if err := s.bridge.TakeUploadLimit(actor.ID); err != nil {
		return err
	}
	manifest, files, err := readArchive(w, r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	var uploaded, ids []string
	defer func() {
		if len(uploaded) == 0 {
			return
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = db.DeleteOrphans(cleanup, s.pool, s.store, uploaded)
	}()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	incomplete := 0
	for _, q := range manifest.Questions {
		id := uuid.NewString()
		if err := s.resolveArchiveMedia(ctx, &q, id, files, &uploaded); err != nil {
			return err
		}
		finalStatus, err := s.insertArchiveQuestion(ctx, tx, actor.ID, id, q)
		if err != nil {
			return err
		}
		if finalStatus == "incomplete" {
			incomplete++
		}
		ids = append(ids, id)
	}
	if len(files) != 0 {
		return errBad("题库包包含未引用的文件")
	}
	if err := s.enqueueIndexVectorsTx(ctx, tx, actor.ID, ids); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	uploaded = nil
	s.bridge.WriteJSON(w, http.StatusCreated, map[string]any{"questionIds": ids, "incomplete": incomplete})
	return nil
}

// Each member is consumed once, bounding both expanded data and storage writes.
// Treat every external bitmap like an unreviewed Word image, regardless of the
// claimed status. The persistent docx- marker also blocks later status edits.
func (s *Service) resolveArchiveMedia(ctx context.Context, q *archiveQuestion, id string, files archiveFiles, uploaded *[]string) error {
	for _, p := range q.panels() {
		if *p.svg != nil {
			name := **p.svg
			svg := validArchiveSVG(name, files)
			if svg == nil {
				return errBad("题库包中的 SVG 无效")
			}
			*p.svg = svg
			delete(files, name)
		}
		if *p.key == nil {
			continue
		}
		name := **p.key
		data := files[name]
		ext := archiveBitmapExtension(data)
		if ext == "" {
			return errBad("题库包中的位图缺失或格式错误")
		}
		if s.store == nil {
			return errConflict("配图存储不可用")
		}
		key := "questions/" + id + "/figures/docx-archive-" + uuid.NewString() + "." + ext
		if err := s.store.Put(ctx, key, data); err != nil {
			return err
		}
		*uploaded = append(*uploaded, key)
		delete(files, name)
		*p.key = &key
		q.PoolStatus = "incomplete"
	}
	// A diagram may be supplied entirely by choice panels or child parts.
	// Use the same completeness rules as the assembly endpoint.
	var media exports.ExportQuestion
	if json.Unmarshal(marshalJSONArray(q.StructuredOptions), &media.StructuredOptions) != nil ||
		json.Unmarshal(marshalJSONArray(q.Parts), &media.Parts) != nil {
		return errBad("题库包配图格式无效")
	}
	media.StemLatex, media.OptionLayout = q.StemLatex, q.OptionLayout
	media.FigureKind, media.FigureSVG, media.FigureImageKey = q.FigureKind, derefStr(q.FigureSvg), derefStr(q.FigureImageKey)
	if media.AssemblyVectorProblem() != "" {
		q.PoolStatus = "incomplete"
	}
	return nil
}

func (s *Service) insertArchiveQuestion(ctx context.Context, tx pgx.Tx, owner, id string, q archiveQuestion) (string, error) {
	// Normalize legacy ai_unverified before reusing the teacher create parser so
	// exported historical archives import safely clamped to candidate/incomplete.
	if q.AnswerSource == "ai_unverified" {
		q.AnswerSource = "ai_generated"
	}
	// Reuse the teacher create parser after replacing all archive references.
	data, err := json.Marshal(q)
	if err != nil {
		return "", err
	}
	var payload createQuestionPayload
	if err := json.Unmarshal(data, &payload); err != nil {
		return "", errBad("题库包题目格式无效")
	}
	f, err := parseCreateQuestionPayload(payload)
	if err != nil {
		return "", err
	}
	if _, err := payload.topics(f.KnowledgePoints); err != nil {
		return "", err
	}
	if len(f.Parts) > 0 && math.Round(f.DefaultMaxScore*100) != math.Round(sumPartsMaxScore(f.Parts)*100) {
		return "", errBad("复合题总分必须等于各小问分值之和")
	}
	n := normalizeQuestionContent(normalizeQuestionInput{
		Kind: f.Kind, StemLatex: f.StemLatex, OptionsJSON: f.OptionsJSON, StructuredOptions: f.StructuredOptions,
		OptionLayout: f.OptionLayout, Parts: f.Parts, FigureKind: f.FigureKind, FigureSvg: f.FigureSvg,
		FigureImageKey: q.FigureImageKey, KnowledgePoints: f.KnowledgePoints,
	})
	if err := validateNormalizedContent(n); err != nil {
		return "", err
	}
	finalStatus := resolveArchivePoolStatus(
		f.PoolStatus, f.AnswerSource, n.StemLatex, f.AnalysisLatex,
		f.FigureKind, n.OptionLayout, q.FigureImageKey, n.FigureSvg, f.FigureTikz,
		hasNonNullJSONBytes(f.DiagramSpec), n.StructuredOptions, n.Parts,
	)
	stamp := s.nowFn()
	partsRaw := marshalJSONArray(f.Parts)
	_, err = s.q.WithTx(tx).InsertQuestion(ctx, sqlcgen.InsertQuestionParams{
		ID: id, OwnerID: owner, PoolStatus: finalStatus, Subject: f.Subject, Kind: f.Kind, DefaultMaxScore: f.DefaultMaxScore,
		// Preserve legacy option groups even when their parent was tagged written.
		StemLatex: f.StemLatex, OptionsJson: marshalJSONArray(f.OptionsJSON), StructuredOptions: marshalJSONArray(f.StructuredOptions),
		OptionLayout: f.OptionLayout, Parts: partsRaw, AnswerLatex: f.AnswerLatex, AnalysisLatex: f.AnalysisLatex,
		AnswerSource: f.AnswerSource, FigureKind: f.FigureKind, FigureSvg: n.FigureSvg, FigureImageKey: q.FigureImageKey,
		FigureCaption: f.FigureCaption, FigureMode: f.FigureMode, KnowledgePoints: marshalJSONArray(f.KnowledgePoints),
		Rubric: marshalJSONArray(f.Rubric), ContentFingerprint: n.ContentFingerprint, NormalizedText: n.NormalizedText,
		CreatedAt: stamp, UpdatedAt: stamp,
		HasAnswerConflict: false, Column33: "not_applicable",
		IsPlaceholderStem: domainpolicy.HasPlaceholderStem(f.StemLatex, "", partsRaw),
		Column35:          []byte("[]"),
	})
	if err != nil {
		return "", err
	}
	return finalStatus, payload.save(ctx, tx, id, id, nil)
}
