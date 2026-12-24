package extract

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pgvector/pgvector-go"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// IndexVectorsWorker processes "index_vectors" River jobs to compute normalized_text and
// 1536-dim embeddings for questions and paper_questions without overwriting concurrent teacher edits.
type IndexVectorsWorker struct {
	river.WorkerDefaults[queue.IndexVectorsArgs]
	Pool    *pgxpool.Pool
	Box     *crypto.SecretBox
	PyTools *pytools.Client
	Gateway *agent.ModelGateway
	Logger  *slog.Logger
}

func (w *IndexVectorsWorker) Work(ctx context.Context, job *river.Job[queue.IndexVectorsArgs]) error {
	return w.RunArgs(ctx, job.Args)
}

// RunArgs executes vector indexing directly (usable by River worker and tests).
func (w *IndexVectorsWorker) RunArgs(ctx context.Context, args queue.IndexVectorsArgs) error {
	if w.Pool == nil {
		return fmt.Errorf("index_vectors worker pool not configured")
	}
	q := sqlcgen.New(w.Pool)

	qids := append([]string(nil), args.QuestionIDs...)
	if args.PaperID != "" {
		paperQids, err := q.ListQuestionIDsForPaper(ctx, args.PaperID)
		if err != nil {
			return fmt.Errorf("list question ids for paper %s: %w", args.PaperID, err)
		}
		seen := make(map[string]struct{}, len(qids))
		for _, id := range qids {
			seen[id] = struct{}{}
		}
		for _, id := range paperQids {
			if _, ok := seen[id]; !ok {
				seen[id] = struct{}{}
				qids = append(qids, id)
			}
		}
	}

	// Cache per-owner embedding mode & provider resolution across the batch.
	type ownerEmbedCfg struct {
		mode string
		cfg  *agent.ModelConfig
	}
	ownerCache := make(map[string]ownerEmbedCfg)
	resolveOwner := func(ownerID string) ownerEmbedCfg {
		if c, ok := ownerCache[ownerID]; ok {
			return c
		}
		res := ownerEmbedCfg{mode: "auto"}
		if u, err := q.GetUserByID(ctx, ownerID); err == nil {
			res.mode = parseUserPrefs(u.Prefs).EmbeddingMode
		}
		if res.mode != "off" && res.mode != "local" && w.Box != nil {
			if mc, err := ResolveModelConfig(ctx, q, w.Box, ownerID, "", "embedding", true); err == nil && mc.EmbeddingModel != "" {
				res.cfg = mc
			}
		}
		ownerCache[ownerID] = res
		return res
	}

	for _, qid := range qids {
		if err := ctx.Err(); err != nil {
			return err
		}
		row, err := q.GetQuestionForVectorIndex(ctx, qid)
		if err != nil {
			if db.IsNotFound(err) {
				continue
			}
			return err
		}
		oc := resolveOwner(row.OwnerID)
		if oc.mode == "off" {
			continue
		}
		expectedSpace := agent.LocalEmbeddingSpace
		if oc.mode != "local" && oc.cfg != nil && oc.cfg.EmbeddingModel != "" {
			expectedSpace = fmt.Sprintf("ext:%s:%s", oc.cfg.ProviderID, oc.cfg.EmbeddingModel)
		}

		normText := row.NormalizedText
		if strings.TrimSpace(normText) == "" {
			normText = buildNormalizedTextFromQuestion(row.StemLatex, row.OptionsJson, row.Parts, row.KnowledgePoints)
		}
		fp := row.ContentFingerprint
		if fp == "" {
			fp = figures.ComputeQuestionFingerprint(
				row.Kind,
				row.StemLatex,
				decodeStructuredOptsJSON(row.StructuredOptions),
				decodeStringSliceJSON(row.OptionsJson),
				decodePartsJSON(row.Parts),
			)
		}

		hasEmb, _ := row.HasEmbedding.(bool)
		alreadyCurrent := hasEmb && row.EmbeddingSpace == expectedSpace && strings.TrimSpace(row.NormalizedText) != ""

		pqs, err := q.ListPaperQuestionsForVectorIndexByQuestionID(ctx, &row.ID)
		if err != nil {
			return err
		}
		pqsAllCurrent := true
		for _, pq := range pqs {
			pqHasEmb, _ := pq.HasEmbedding.(bool)
			if !pqHasEmb || pq.EmbeddingSpace != expectedSpace || strings.TrimSpace(pq.NormalizedText) == "" {
				pqsAllCurrent = false
				break
			}
		}
		if alreadyCurrent && pqsAllCurrent && !args.Force {
			continue
		}

		vec, space, err := agent.EmbedText(ctx, w.Gateway, w.PyTools, oc.cfg, oc.mode, normText)
		if err != nil {
			if w.Logger != nil {
				w.Logger.Warn("index_vectors embedding failed for question", "questionId", qid, "err", err)
			}
			continue
		}
		vecLiteral := pgvector.NewVector(vec).String()

		if !alreadyCurrent || args.Force {
			stamp := nextMonotonicTime(row.UpdatedAt)
			// Update ONLY vector columns conditioned on unchanged stem_latex (never overwrites concurrent edits).
			if _, err := q.UpdateQuestionVectorColumns(ctx, sqlcgen.UpdateQuestionVectorColumnsParams{
				ID:                 row.ID,
				NormalizedText:     normText,
				ContentFingerprint: fp,
				Column4:            vecLiteral,
				EmbeddingSpace:     space,
				UpdatedAt:          stamp,
				StemLatex:          row.StemLatex,
			}); err != nil {
				return fmt.Errorf("update question vector %s: %w", row.ID, err)
			}
		}

		// Sync transitional paper_questions referencing this pool question.
		for _, pq := range pqs {
			pqHasEmb, _ := pq.HasEmbedding.(bool)
			if pqHasEmb && pq.EmbeddingSpace == space && strings.TrimSpace(pq.NormalizedText) != "" && !args.Force {
				continue
			}
			pqStamp := nextMonotonicTime(pq.UpdatedAt)
			if _, err := q.UpdatePaperQuestionVectorColumns(ctx, sqlcgen.UpdatePaperQuestionVectorColumnsParams{
				ID:             pq.ID,
				NormalizedText: normText,
				Column3:        vecLiteral,
				EmbeddingSpace: space,
				UpdatedAt:      pqStamp,
				StemLatex:      pq.StemLatex,
			}); err != nil {
				return fmt.Errorf("update paper_question vector %s: %w", pq.ID, err)
			}
		}
	}

	// Also cover any paper_questions on args.PaperID whose question_id is null.
	if args.PaperID != "" {
		pqs, err := q.ListPaperQuestionsForVectorIndexByPaperID(ctx, args.PaperID)
		if err != nil {
			return err
		}
		for _, pq := range pqs {
			if pq.QuestionID != nil && *pq.QuestionID != "" {
				continue
			}
			oc := resolveOwner(pq.OwnerID)
			if oc.mode == "off" {
				continue
			}
			expectedSpace := agent.LocalEmbeddingSpace
			if oc.mode != "local" && oc.cfg != nil && oc.cfg.EmbeddingModel != "" {
				expectedSpace = fmt.Sprintf("ext:%s:%s", oc.cfg.ProviderID, oc.cfg.EmbeddingModel)
			}
			pqHasEmb, _ := pq.HasEmbedding.(bool)
			if pqHasEmb && pq.EmbeddingSpace == expectedSpace && strings.TrimSpace(pq.NormalizedText) != "" && !args.Force {
				continue
			}
			normText := pq.NormalizedText
			if strings.TrimSpace(normText) == "" {
				normText = agent.NormalizeLatexForSearch(pq.StemLatex, nil)
			}
			vec, space, err := agent.EmbedText(ctx, w.Gateway, w.PyTools, oc.cfg, oc.mode, normText)
			if err != nil {
				continue
			}
			_, _ = q.UpdatePaperQuestionVectorColumns(ctx, sqlcgen.UpdatePaperQuestionVectorColumnsParams{
				ID:             pq.ID,
				NormalizedText: normText,
				Column3:        pgvector.NewVector(vec).String(),
				EmbeddingSpace: space,
				UpdatedAt:      nextMonotonicTime(pq.UpdatedAt),
				StemLatex:      pq.StemLatex,
			})
		}
	}
	return nil
}

func buildNormalizedTextFromQuestion(stem string, optsRaw, partsRaw, kpsRaw []byte) string {
	var partsText []string
	partsText = append(partsText, stem)
	partsText = append(partsText, decodeStringSliceJSON(optsRaw)...)
	for _, p := range decodePartsJSON(partsRaw) {
		partsText = append(partsText, p.StemLatex)
	}
	return agent.NormalizeLatexForSearch(strings.Join(partsText, " "), decodeStringSliceJSON(kpsRaw))
}

func decodeStructuredOptsJSON(raw []byte) []figures.StructuredOption {
	if len(raw) == 0 {
		return []figures.StructuredOption{}
	}
	var out []figures.StructuredOption
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []figures.StructuredOption{}
	}
	return out
}

func decodeStringSliceJSON(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func decodePartsJSON(raw []byte) []figures.QuestionPart {
	if len(raw) == 0 {
		return []figures.QuestionPart{}
	}
	var out []figures.QuestionPart
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []figures.QuestionPart{}
	}
	return out
}

func nextMonotonicTime(prevs ...time.Time) time.Time {
	now := time.Now().UTC().Truncate(time.Millisecond)
	var maxPrev time.Time
	for _, t := range prevs {
		tu := t.UTC().Truncate(time.Millisecond)
		if tu.After(maxPrev) {
			maxPrev = tu
		}
	}
	if !maxPrev.IsZero() && !now.After(maxPrev) {
		return maxPrev.Add(time.Millisecond)
	}
	return now
}
