package grader

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pgvector/pgvector-go"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// VectorIndexWorker wraps extract.IndexVectorsWorker and additionally indexes MistakeIDs
// so internal/extract remains untouched while mistake vector indexing is 100% covered.
type VectorIndexWorker struct {
	river.WorkerDefaults[queue.IndexVectorsArgs]
	ExtractWorker *extract.IndexVectorsWorker
	Pool          *pgxpool.Pool
	Box           *crypto.SecretBox
	PyTools       *pytools.Client
	Gateway       *agent.ModelGateway
	Logger        *slog.Logger
}

func (w *VectorIndexWorker) Work(ctx context.Context, job *river.Job[queue.IndexVectorsArgs]) error {
	args := job.Args
	if w.ExtractWorker != nil && (len(args.QuestionIDs) > 0 || args.PaperID != "") {
		if err := w.ExtractWorker.RunArgs(ctx, args); err != nil {
			return err
		}
	}
	if len(args.MistakeIDs) > 0 && w.Pool != nil {
		return w.indexMistakes(ctx, args.MistakeIDs, args.Force)
	}
	return nil
}

func (w *VectorIndexWorker) indexMistakes(ctx context.Context, ids []string, force bool) error {
	q := sqlcgen.New(w.Pool)
	var retryableErrs []error
	for _, mid := range ids {
		if err := ctx.Err(); err != nil {
			return err
		}
		m, err := q.GetMistakeByID(ctx, mid)
		if err != nil {
			if db.IsNotFound(err) {
				continue
			}
			retryableErrs = append(retryableErrs, fmt.Errorf("get mistake %s: %w", mid, err))
			continue
		}
		u, err := q.GetUserByID(ctx, m.OwnerID)
		if err != nil {
			if db.IsNotFound(err) {
				continue
			}
			retryableErrs = append(retryableErrs, fmt.Errorf("get owner %s: %w", m.OwnerID, err))
			continue
		}
		if u.Disabled {
			continue
		}
		mode := parseUserPrefs(u.Prefs).EmbeddingMode
		if mode == "off" {
			continue
		}
		var cfg *agent.ModelConfig
		if mode != "local" && w.Box != nil {
			if mc, cerr := ResolveModelConfig(ctx, q, w.Box, m.OwnerID, "", "embedding", true); cerr == nil && mc.EmbeddingModel != "" {
				cfg = mc
			}
		}
		expectedSpace := agent.LocalEmbeddingSpace
		if mode != "local" && cfg != nil && cfg.EmbeddingModel != "" {
			expectedSpace = fmt.Sprintf("ext:%s:%s", cfg.ProviderID, cfg.EmbeddingModel)
		}
		normText := m.NormalizedText
		if strings.TrimSpace(normText) == "" {
			normText = agent.NormalizeLatexForSearch(m.StemLatex, nil)
		}
		if m.HasEmbedding && m.EmbeddingSpace == expectedSpace && strings.TrimSpace(m.NormalizedText) != "" && !force {
			continue
		}
		vec, space, err := agent.EmbedText(ctx, w.Gateway, w.PyTools, cfg, mode, firstNonEmpty(normText, m.StemLatex))
		if err != nil {
			if mode == "provider" && strings.Contains(err.Error(), "请先配置") {
				continue
			}
			retryableErrs = append(retryableErrs, fmt.Errorf("embed mistake %s: %w", mid, err))
			continue
		}
		pv := pgvector.NewVector(vec)
		txErr := runTxWithLockRetry(ctx, w.Pool, func(_ pgx.Tx, tq *sqlcgen.Queries) error {
			live, lerr := tq.LockMistakeByID(ctx, m.ID)
			if lerr != nil {
				if db.IsNotFound(lerr) {
					return nil
				}
				return lerr
			}
			if live.StemLatex != m.StemLatex || live.NormalizedText != m.NormalizedText {
				return nil
			}
			_, uerr := tq.UpdateMistakeVector(ctx, sqlcgen.UpdateMistakeVectorParams{
				ID: live.ID, NormalizedText: normText, Column3: &pv, EmbeddingSpace: space,
				UpdatedAt: NextMonotonicTime(live.UpdatedAt),
			})
			return uerr
		})
		if txErr != nil {
			retryableErrs = append(retryableErrs, fmt.Errorf("save vector mistake %s: %w", mid, txErr))
		}
	}
	return errors.Join(retryableErrs...)
}
