package queue_test

import (
	"context"
	"encoding/json"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

func TestRiverTransactionalAtomicityAndPGListenNotify(t *testing.T) {
	h := testpg.Open(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 1. River migrations are idempotent when re-run on an already migrated database.
	if _, err := queue.MigrateRiver(ctx, h.Pool); err != nil {
		t.Fatalf("second MigrateRiver should be idempotent: %v", err)
	}

	// Seed a user so we can test business writes to `topics` in the same PG transaction.
	uid := "u-queue-" + uuid.NewString()[:8]
	pwHash, err := crypto.HashPassword("QueueTestPassword123!")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, 'teacher', $3, 1, false, '{"locale":"zh-CN"}'::jsonb, now())`,
		uid, "queue_teacher", pwHash,
	); err != nil {
		t.Fatalf("seed user: %v", err)
	}

	// Start PG LISTEN/NOTIFY bus before starting River workers.
	bus, err := queue.NewNotifyBus(h.Pool, nil, queue.NotifyChannelProgress)
	if err != nil {
		t.Fatalf("NewNotifyBus: %v", err)
	}
	busCtx, busCancel := context.WithCancel(ctx)
	defer busCancel()
	go func() { _ = bus.Run(busCtx) }()
	select {
	case <-bus.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("NotifyBus failed to enter LISTEN state")
	}

	eventsCh, unsub := bus.Subscribe(queue.NotifyChannelProgress, 16)
	defer unsub()

	mgr, err := queue.NewManager(ctx, h.Pool, queue.Options{
		WorkersEnabled:     true,
		DefaultConcurrency: 2,
		AnchorConcurrency:  2,
		TestOnly:           true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("River Start: %v", err)
	}
	defer func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = mgr.Stop(stopCtx)
	}()

	// 2. Transaction ROLLBACK must roll back BOTH the business row AND the River job atomically.
	rolledBackTopicID := "topic-rollback-1"
	txRoll, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin rollback tx: %v", err)
	}
	if _, err := txRoll.Exec(ctx,
		`INSERT INTO topics (id, owner_id, title, created_at) VALUES ($1, $2, 'rolled back', now())`,
		rolledBackTopicID, uid,
	); err != nil {
		t.Fatalf("insert topic in rollback tx: %v", err)
	}
	if _, err := mgr.InsertTx(ctx, txRoll, queue.ProgressPulseArgs{
		Channel: queue.NotifyChannelProgress,
		Event: queue.ProgressEvent{
			Type:   "paper",
			ID:     "must-never-fire",
			Status: "done",
		},
	}, nil); err != nil {
		t.Fatalf("InsertTx in rollback tx: %v", err)
	}
	if err := txRoll.Rollback(ctx); err != nil {
		t.Fatalf("Rollback: %v", err)
	}

	var topicCount int
	if err := h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM topics WHERE id = $1`, rolledBackTopicID).Scan(&topicCount); err != nil {
		t.Fatalf("query rolled back topic: %v", err)
	}
	if topicCount != 0 {
		t.Fatalf("expected rolled back topic count 0, got %d", topicCount)
	}

	// 3. Transaction COMMIT atomically persists business row + enqueues default & anchor jobs;
	// River workers consume both queues and deliver live PG LISTEN/NOTIFY events.
	committedTopicID := "topic-commit-1"
	txCommit, err := h.Pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin commit tx: %v", err)
	}
	if _, err := txCommit.Exec(ctx,
		`INSERT INTO topics (id, owner_id, title, created_at) VALUES ($1, $2, 'committed', now())`,
		committedTopicID, uid,
	); err != nil {
		t.Fatalf("insert topic in commit tx: %v", err)
	}
	if _, err := mgr.InsertTx(ctx, txCommit, queue.ProgressPulseArgs{
		Channel: queue.NotifyChannelProgress,
		Event: queue.ProgressEvent{
			Type:    "submission",
			ID:      "sub-live-1",
			Status:  "done",
			Message: "graded via river default queue",
		},
	}, nil); err != nil {
		t.Fatalf("InsertTx default queue: %v", err)
	}
	if _, err := mgr.InsertTx(ctx, txCommit, queue.AnchorProbeArgs{
		Channel: queue.NotifyChannelProgress,
		Tag:     "anchor-live-1",
	}, nil); err != nil {
		t.Fatalf("InsertTx anchor queue: %v", err)
	}
	if err := txCommit.Commit(ctx); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	received := make(map[string]queue.ProgressEvent)
	deadline := time.After(8 * time.Second)
	for len(received) < 2 {
		select {
		case msg := <-eventsCh:
			var ev queue.ProgressEvent
			if err := json.Unmarshal([]byte(msg.Payload), &ev); err != nil {
				t.Fatalf("unmarshal notify payload %q: %v", msg.Payload, err)
			}
			if ev.ID == "must-never-fire" {
				t.Fatal("rolled-back River job executed unexpectedly!")
			}
			received[ev.ID] = ev
		case <-deadline:
			t.Fatalf("timed out waiting for River + PG NOTIFY events, received=%v", received)
		}
	}

	if received["sub-live-1"].Status != "done" || received["anchor-live-1"].Type != "anchor" {
		t.Fatalf("unexpected received events: %+v", received)
	}
	if err := h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM topics WHERE id = $1`, committedTopicID).Scan(&topicCount); err != nil {
		t.Fatalf("query committed topic: %v", err)
	}
	if topicCount != 1 {
		t.Fatalf("expected committed topic count 1, got %d", topicCount)
	}
}

func TestConcurrentMigrateRiverAndNotifyBusHijackAndDroppedCounter(t *testing.T) {
	h := testpg.Open(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 1. Concurrent MigrateRiver calls serialized via session-level pg_advisory_lock(44221923).
	var wg sync.WaitGroup
	errCh := make(chan error, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := queue.MigrateRiver(ctx, h.Pool)
			errCh <- err
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		if err != nil {
			t.Fatalf("concurrent MigrateRiver failed: %v", err)
		}
	}

	// 2. NotifyBus hijacks its LISTEN connection so it does not hold a pool slot, and tracks slow drops.
	bus, err := queue.NewNotifyBus(h.Pool, nil, queue.NotifyChannelProgress)
	if err != nil {
		t.Fatalf("NewNotifyBus: %v", err)
	}
	busCtx, busCancel := context.WithCancel(ctx)
	busDone := make(chan error, 1)
	go func() { busDone <- bus.Run(busCtx) }()
	select {
	case <-bus.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("NotifyBus failed to enter LISTEN state")
	}

	if acquired := h.Pool.Stat().AcquiredConns(); acquired != 0 {
		t.Fatalf("hijacked NotifyBus must not consume pool acquired quota, got %d", acquired)
	}

	// Create slow subscriber with buffer=1 and publish 5 notifications without draining.
	_, unsub := bus.Subscribe(queue.NotifyChannelProgress, 1)
	defer unsub()
	for i := 0; i < 5; i++ {
		if err := queue.PublishNotify(ctx, h.Pool, queue.NotifyChannelProgress, `{"type":"ping"}`); err != nil {
			t.Fatalf("PublishNotify: %v", err)
		}
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && bus.Dropped() == 0 {
		time.Sleep(25 * time.Millisecond)
	}
	if bus.Dropped() == 0 {
		t.Fatal("expected NotifyBus.Dropped() > 0 when slow subscriber buffer overflows")
	}

	busCancel()
	select {
	case <-busDone:
	case <-time.After(5 * time.Second):
		t.Fatal("NotifyBus did not exit cleanly after context cancellation")
	}
}
