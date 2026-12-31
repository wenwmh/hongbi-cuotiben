package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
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
	healthcheck := flag.Bool("healthcheck", false, "probe local /api/health liveness endpoint and exit")
	readycheck := flag.Bool("readycheck", false, "probe local /api/ready readiness endpoint and exit")
	migrateOnly := flag.Bool("migrate-only", false, "apply embedded SQL and River migrations and exit")
	flag.Parse()
	if *healthcheck || *readycheck {
		probePath := "/api/health"
		if *readycheck {
			probePath = "/api/ready"
		}
		if err := runLocalProbe(probePath); err != nil {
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

func runLocalProbe(path string) error {
	port := strings.TrimSpace(os.Getenv("GO_PORT"))
	if port == "" {
		port = strings.TrimSpace(os.Getenv("PORT"))
	}
	if port == "" {
		port = "8083"
	}
	host := strings.TrimSpace(os.Getenv("HOST"))
	if host == "" || host == "0.0.0.0" || host == "::" || host == "[::]" {
		host = "127.0.0.1"
	} else {
		host = strings.Trim(host, "[]")
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://" + net.JoinHostPort(host, port) + path)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("probe %s returned status %d", path, resp.StatusCode)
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

	store, err := buildStorage(cfg)
	if err != nil {
		return err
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

	// LIFO guarantee: runCtx cancels BEFORE riverPool.Close() and pool.Close() execute.
	runCtx, cancelRun := context.WithCancel(context.Background())
	defer cancelRun()

	if err := db.EnsureBootstrapAdmin(ctx, pool, cfg.BootstrapAdminUsername, cfg.BootstrapAdminPassword); err != nil {
		return fmt.Errorf("bootstrap admin: %w", err)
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
	recordAuxUsage := func(stage string) func(string, agent.AIMeta) {
		return func(ownerID string, meta agent.AIMeta) {
			apiServer.AuxUsage().RecordMeta(ownerID, stage, meta)
		}
	}
	extractWorker := &extract.ExtractPaperWorker{
		Pool:           pool,
		Box:            box,
		Store:          store,
		PyTools:        pyClient,
		Engine:         reactEngine,
		WorkDir:        cfg.WorkDir,
		Logger:         logger,
		RecordAuxUsage: recordAuxUsage("extract"),
	}
	extractVectorWorker := &extract.IndexVectorsWorker{
		Pool:    pool,
		Box:     box,
		PyTools: pyClient,
		Gateway: agentGW,
		Logger:  logger,
	}

	if cfg.RiverWorkersEnabled {
		var generations sync.WaitGroup
		generations.Add(1)
		go func() {
			defer generations.Done()
			extractVectorWorker.RunGenerations(runCtx)
		}()
		defer func() {
			cancelRun()
			generations.Wait()
		}()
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
		Store:          db.ProtectStorage(pool, store),
		PyTools:        pyClient,
		Engine:         reactEngine,
		NotifyBus:      notifyBus,
		WorkDir:        cfg.WorkDir,
		Logger:         logger,
		RecordAuxUsage: recordAuxUsage("helper"),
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
	if cfg.RiverWorkersEnabled {
		go func() {
			if rerr := grader.ReconcileUnpublishedBatchesConsensus(runCtx, graderDeps); rerr != nil && !errors.Is(rerr, context.Canceled) {
				logger.Warn("unpublished batches consensus sweep incomplete", "err", rerr)
			}
		}()
	}
	apiServer.SetRiverReadyCheck(func(probeCtx context.Context) error {
		if cfg.RiverWorkersEnabled {
			select {
			case <-qMgr.Client.Stopped():
				return errors.New("river worker stopped")
			default:
			}
		}
		var n int
		if err := riverPool.QueryRow(probeCtx, "SELECT count(*) FROM river_migration").Scan(&n); err != nil {
			return err
		}
		if n <= 0 {
			return errors.New("river schema empty")
		}
		return nil
	})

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

	// Graceful teardown: close SSE hubs -> drain HTTP (10s) -> drain River (15s+5s) -> stop PG LISTEN.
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

func buildStorage(cfg *config.Config) (storage.Store, error) {
	switch cfg.StorageDriver {
	case "", "local":
		localStore, err := storage.NewLocalFS(cfg.LocalStorageDir)
		if err != nil {
			return nil, fmt.Errorf("init local storage: %w", err)
		}
		return localStore, nil
	case "s3":
		tok := strings.TrimSpace(os.Getenv("S3_SESSION_TOKEN"))
		if tok == "" {
			tok = strings.TrimSpace(os.Getenv("AWS_SESSION_TOKEN"))
		}
		s3Store, err := storage.NewS3Store(storage.S3Config{
			Endpoint:        cfg.S3Endpoint,
			Region:          cfg.S3Region,
			Bucket:          cfg.S3Bucket,
			Prefix:          cfg.S3Prefix,
			PathStyle:       cfg.S3PathStyle,
			AccessKeyID:     cfg.S3AccessKeyID,
			SecretAccessKey: cfg.S3SecretAccessKey,
			SessionToken:    tok,
			TempDir:         cfg.WorkDir,
		})
		if err != nil {
			return nil, fmt.Errorf("init s3 storage: %w", err)
		}
		return s3Store, nil
	default:
		return nil, fmt.Errorf("unsupported storage driver %q", cfg.StorageDriver)
	}
}
