package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata"

	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

func main() {
	healthcheck := flag.Bool("healthcheck", false, "probe local /api/health endpoint and exit")
	migrateOnly := flag.Bool("migrate-only", false, "apply embedded SQL and River migrations and exit")
	flag.Parse()
	if *healthcheck {
		if err := runHealthcheck(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if *migrateOnly {
		if err := runMigrateOnly(logger); err != nil {
			logger.Error("hongbi-core migration failed", "err", err)
			os.Exit(1)
		}
		return
	}
	if err := run(logger); err != nil {
		logger.Error("hongbi-core terminated with error", "err", err)
		os.Exit(1)
	}
}

func runMigrateOnly(logger *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	pool, err := db.NewPool(ctx, db.PoolConfigFromConfig(cfg))
	if err != nil {
		return fmt.Errorf("init postgres pool: %w", err)
	}
	defer pool.Close()
	applied, err := db.RunMigrations(ctx, pool)
	if err != nil {
		return fmt.Errorf("run sql migrations: %w", err)
	}
	riverPool, err := db.NewPool(ctx, db.RiverPoolConfigFromConfig(cfg))
	if err != nil {
		return fmt.Errorf("init river postgres pool: %w", err)
	}
	defer riverPool.Close()
	if _, err := queue.MigrateRiver(ctx, riverPool); err != nil {
		return fmt.Errorf("run river migrations: %w", err)
	}
	logger.Info("migrations completed", "applied", applied)
	return nil
}

func runHealthcheck() error {
	port := strings.TrimSpace(os.Getenv("GO_PORT"))
	if port == "" {
		port = strings.TrimSpace(os.Getenv("PORT"))
	}
	if port == "" {
		port = "8083"
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + port + "/api/health")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("healthcheck returned status %d", resp.StatusCode)
	}
	return nil
}

func run(logger *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("load config: %w", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	return runWithConfig(ctx, cfg, logger)
}

func runWithConfig(ctx context.Context, cfg *config.Config, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	if strings.HasPrefix(cfg.PublicOrigin, "https://") && !cfg.CookieSecure {
		logger.Warn("PUBLIC_ORIGIN uses https:// while COOKIE_SECURE=false; session cookies lack Secure flag",
			"publicOrigin", cfg.PublicOrigin)
	}

	box, err := crypto.NewSecretBox(cfg.KeyEncryptionKey)
	if err != nil {
		return fmt.Errorf("init secret box: %w", err)
	}

	pool, err := db.NewPool(ctx, db.PoolConfigFromConfig(cfg))
	if err != nil {
		return fmt.Errorf("init postgres pool: %w", err)
	}
	defer pool.Close()

	if applied, err := db.RunMigrations(ctx, pool); err != nil {
		return fmt.Errorf("run sql migrations: %w", err)
	} else if len(applied) > 0 {
		logger.Info("applied embedded SQL migrations", "migrations", applied)
	}

	riverPool, err := db.NewPool(ctx, db.RiverPoolConfigFromConfig(cfg))
	if err != nil {
		return fmt.Errorf("init river postgres pool: %w", err)
	}
	defer riverPool.Close()

	// LIFO guarantee: runCtx is cancelled BEFORE riverPool.Close() and pool.Close() execute.
	// Derive from context.Background() so SIGTERM does not prematurely cancel in-flight River
	// workers before qMgr.Stop(shutdownCtx) finishes draining them.
	runCtx, cancelRun := context.WithCancel(context.Background())
	defer cancelRun()

	if err := db.EnsureBootstrapAdmin(ctx, pool, cfg.BootstrapAdminUsername, cfg.BootstrapAdminPassword); err != nil {
		return fmt.Errorf("bootstrap admin: %w", err)
	}

	var store storage.Store
	if cfg.StorageDriver == "local" {
		localStore, err := storage.NewLocalFS(cfg.LocalStorageDir)
		if err != nil {
			return fmt.Errorf("init local storage: %w", err)
		}
		store = localStore
	}

	pyClient, err := pytools.NewClient(pytools.Config{
		BaseURL: cfg.PyToolsURL,
		UDSPath: cfg.PyToolsUDS,
	})
	if err != nil {
		return fmt.Errorf("init py-tools client: %w", err)
	}
	defer pyClient.Close()

	apiServer, err := httpx.NewServer(httpx.ServerDeps{
		Config:  cfg,
		Pool:    pool,
		Box:     box,
		Storage: store,
		PyTools: pyClient,
		Logger:  logger,
	})
	if err != nil {
		return fmt.Errorf("init http server: %w", err)
	}
	defer httpx.CloseM2CHubs(apiServer)
	defer httpx.CloseM3BHubs(apiServer)

	agentGW := agent.NewModelGateway(agent.DefaultInfraNetguardOptions(cfg.PyToolsURL, cfg.Port))
	reactEngine := agent.NewReActEngine(agentGW)
	recordAuxUsage := func(ownerID string, meta agent.AIMeta) {
		apiServer.AuxUsage().Record(ownerID, meta.CallID, meta.InputTokens, meta.OutputTokens, meta.CostUsd)
	}
	extractWorker := &extract.ExtractPaperWorker{
		Pool:           pool,
		Box:            box,
		Store:          store,
		PyTools:        pyClient,
		Engine:         reactEngine,
		WorkDir:        cfg.WorkDir,
		Logger:         logger,
		RecordAuxUsage: recordAuxUsage,
	}
	extractVectorWorker := &extract.IndexVectorsWorker{
		Pool:    pool,
		Box:     box,
		PyTools: pyClient,
		Gateway: agentGW,
		Logger:  logger,
	}

	notifyBus, err := queue.NewNotifyBus(
		pool,
		logger,
		queue.NotifyChannelProgress,
		extract.NotifyChannelPaperEvents,
		queue.NotifyChannelBatchEvents,
	)
	if err != nil {
		return fmt.Errorf("init pg notify bus: %w", err)
	}
	notifyErrCh := make(chan error, 1)
	go func() {
		notifyErrCh <- notifyBus.Run(runCtx)
	}()

	graderDeps := &grader.WorkerDeps{
		Pool:           pool,
		Box:            box,
		Store:          store,
		PyTools:        pyClient,
		Engine:         reactEngine,
		NotifyBus:      notifyBus,
		WorkDir:        cfg.WorkDir,
		Logger:         logger,
		RecordAuxUsage: recordAuxUsage,
	}
	vectorWorker := &grader.VectorIndexWorker{
		ExtractWorker: extractVectorWorker,
		Pool:          pool,
		Box:           box,
		PyTools:       pyClient,
		Gateway:       agentGW,
		Logger:        logger,
	}

	qMgr, err := queue.NewManager(ctx, riverPool, queue.Options{
		WorkersEnabled:     cfg.RiverWorkersEnabled,
		DefaultConcurrency: cfg.RiverDefaultConcurrency,
		AnchorConcurrency:  cfg.RiverAnchorConcurrency,
		Logger:             logger,
		ErrorHandler: grader.NewCompositeErrorHandler(
			extract.NewExtractErrorHandler(pool, logger),
			grader.NewGraderErrorHandler(pool, logger),
		),
		ExtraWorkers: func(w *river.Workers) {
			river.AddWorker(w, extractWorker)
			river.AddWorker(w, vectorWorker)
			river.AddWorker(w, &grader.GradeSubmissionWorker{Deps: graderDeps})
			river.AddWorker(w, &grader.SolveAnchorWorker{Deps: graderDeps})
			river.AddWorker(w, &grader.RegradeQuestionWorker{Deps: graderDeps})
		},
	})
	if err != nil {
		cancelRun()
		<-notifyErrCh
		return fmt.Errorf("init river queue: %w", err)
	}
	extractWorker.RiverClient = qMgr.Client
	graderDeps.RiverClient = qMgr.Client
	if err := qMgr.Start(runCtx); err != nil {
		cancelRun()
		<-notifyErrCh
		return fmt.Errorf("start river worker: %w", err)
	}

	addr := fmt.Sprintf("%s:%d", cfg.Host, cfg.Port)
	httpServer := &http.Server{
		Addr:              addr,
		Handler:           apiServer.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
		ReadTimeout:       180 * time.Second,
		WriteTimeout:      180 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	httpErrCh := make(chan error, 1)
	go func() {
		logger.Info("hongbi-core listening",
			"addr", addr,
			"pyTools", pyClient.Endpoint(),
			"riverWorkers", cfg.RiverWorkersEnabled,
		)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			httpErrCh <- err
			return
		}
		httpErrCh <- nil
	}()

	var runErr error
	select {
	case <-ctx.Done():
		logger.Info("shutdown signal received, draining HTTP server, River workers, and PG LISTEN bus")
	case err := <-httpErrCh:
		if err != nil {
			runErr = fmt.Errorf("http server failed: %w", err)
		}
	}

	// Unified graceful teardown with independent budgets so slow HTTP AI handlers never starve
	// River worker draining or cut off terminal failure DB writes before pool.Close():
	// 1. Close M2-C PaperEventHub and M3-B BatchEventHub immediately so long-lived /events streams exit;
	// 2. Drain HTTP server (10s budget);
	// 3. Drain River workers gracefully (15s budget), falling back to StopAndCancel (5s) if still busy;
	// 4. Cancel runCtx for PG LISTEN bus only after River workers have stopped.
	httpx.CloseM2CHubs(apiServer)
	httpx.CloseM3BHubs(apiServer)

	var shutdownErr error
	httpShutdownCtx, httpCancel := context.WithTimeout(context.Background(), 10*time.Second)
	if err := httpServer.Shutdown(httpShutdownCtx); err != nil {
		shutdownErr = errors.Join(shutdownErr, fmt.Errorf("http shutdown: %w", err))
	}
	httpCancel()

	riverStopCtx, riverCancel := context.WithTimeout(context.Background(), 15*time.Second)
	if err := qMgr.Stop(riverStopCtx); err != nil {
		logger.Warn("river graceful stop timed out, issuing StopAndCancel to let workers flush cleanup", "err", err)
		hardCtx, hardCancel := context.WithTimeout(context.Background(), 5*time.Second)
		if hardErr := qMgr.Client.StopAndCancel(hardCtx); hardErr != nil {
			shutdownErr = errors.Join(shutdownErr, fmt.Errorf("river stop: %w", err), fmt.Errorf("river stop-and-cancel: %w", hardErr))
		}
		hardCancel()
	}
	riverCancel()

	cancelRun()
	select {
	case <-notifyErrCh:
	case <-time.After(5 * time.Second):
		shutdownErr = errors.Join(shutdownErr, errors.New("pg notify bus shutdown timed out"))
	}
	return errors.Join(runErr, shutdownErr)
}
