package grading_test

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestBatchEventHubSingleConnSlowConsumerAndColdStartSSE(t *testing.T) {
	env := newTestEnv(t)
	teacherA, cookieA := env.createUserSession("teacher_sse", "teacher")
	batchID := env.seedBatch(teacherA, "实时 SSE 批次", nil)
	subID := env.seedSubmission(batchID, "周七", "queued", 1, nil)

	// 1. Unit-level test of BatchEventHub single PG LISTEN connection + slow consumer eviction
	hub := grading.NewBatchEventHub(env.pool, nil)
	defer hub.Close()
	slowCh, unsubSlow := hub.Subscribe(batchID, 2)
	defer unsubSlow()
	select {
	case <-hub.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("hub did not become ready")
	}
	if conns := hub.ActiveConnCount(); conns != 1 {
		t.Fatalf("expected exactly 1 dedicated PG LISTEN conn, got %d", conns)
	}

	// Publish 6 notifications rapidly to trigger oldest-frame eviction on buf=2 subscriber
	for i := 0; i < 6; i++ {
		st := "grading"
		if i == 5 {
			st = "done"
		}
		pt := "step"
		payload, _ := json.Marshal(grading.BatchEvent{
			Type:         "submission",
			BatchID:      batchID,
			SubmissionID: subID,
			Status:       st,
			ProgressText: &pt,
		})
		if _, err := env.pool.Exec(context.Background(), "SELECT pg_notify($1, $2)", grading.NotifyChannelBatchEvents, string(payload)); err != nil {
			t.Fatalf("pg_notify: %v", err)
		}
	}
	deadline := time.Now().Add(5 * time.Second)
	for hub.DroppedCount() < 4 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if hub.DroppedCount() < 4 {
		t.Fatalf("expected slow consumer to drop 4 oldest frames, got %d", hub.DroppedCount())
	}
	// Terminal "done" frame must be preserved in the buffer
	sawDone := false
	for len(slowCh) > 0 {
		ev := <-slowCh
		if ev.Status == "done" {
			sawDone = true
		}
	}
	if !sawDone {
		t.Fatal("expected terminal done frame to be preserved after eviction")
	}

	// 2. End-to-end HTTP SSE test over real httptest.Server: snapshot + progress (submission/result/batch_draft) + CloseM3BHubs
	ts := httptest.NewServer(env.srv.Handler())
	defer ts.Close()

	reqCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, ts.URL+"/api/batches/"+batchID+"/events", nil)
	req.AddCookie(cookieA)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("open SSE stream: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("unexpected SSE status=%d ct=%s", resp.StatusCode, resp.Header.Get("Content-Type"))
	}

	reader := bufio.NewReader(resp.Body)
	readEvent := func() (string, string) {
		var evName, evData string
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				t.Fatalf("read SSE line: %v", err)
			}
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				if evName != "" || evData != "" {
					return evName, evData
				}
				continue
			}
			if strings.HasPrefix(line, "event: ") {
				evName = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") {
				evData = strings.TrimPrefix(line, "data: ")
			}
		}
	}

	// First frame must be snapshot containing submissions[]
	evName, evData := readEvent()
	if evName != "snapshot" {
		t.Fatalf("expected first SSE event snapshot, got %q", evName)
	}
	var snapSubs []map[string]any
	if err := json.Unmarshal([]byte(evData), &snapSubs); err != nil || len(snapSubs) != 1 || snapSubs[0]["id"] != subID {
		t.Fatalf("unexpected snapshot payload: %s", evData)
	}

	// Trigger a real batch_draft event via DELETE /api/batches/:id/draft-standard and expect progress frame
	rrDel := env.doJSON(http.MethodDelete, "/api/batches/"+batchID+"/draft-standard", cookieA, nil)
	if rrDel.Code != http.StatusNoContent {
		t.Fatalf("delete draft-standard: %d", rrDel.Code)
	}
	evName, evData = readEvent()
	if evName != "progress" {
		t.Fatalf("expected progress event, got %q", evName)
	}
	var prog grading.BatchEvent
	if err := json.Unmarshal([]byte(evData), &prog); err != nil || prog.Type != "batch_draft" || prog.Status != "cleared" {
		t.Fatalf("unexpected progress payload: %s", evData)
	}

	// 3. Per-user concurrency limit (default 8 -> 9th returns 429)
	extraResps := make([]*http.Response, 0, 7)
	extraCancels := make([]context.CancelFunc, 0, 7)
	for i := 0; i < 7; i++ {
		cCtx, cCancel := context.WithCancel(context.Background())
		extraCancels = append(extraCancels, cCancel)
		cReq, _ := http.NewRequestWithContext(cCtx, http.MethodGet, ts.URL+"/api/batches/"+batchID+"/events", nil)
		cReq.AddCookie(cookieA)
		cResp, cErr := http.DefaultClient.Do(cReq)
		if cErr != nil || cResp.StatusCode != http.StatusOK {
			t.Fatalf("expected SSE conn #%d to succeed, err=%v resp=%v", i+2, cErr, cResp)
		}
		extraResps = append(extraResps, cResp)
	}
	overReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/batches/"+batchID+"/events", nil)
	overReq.AddCookie(cookieA)
	overResp, err := http.DefaultClient.Do(overReq)
	if err != nil {
		t.Fatalf("9th SSE req err: %v", err)
	}
	_ = overResp.Body.Close()
	if overResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on 9th concurrent SSE conn, got %d", overResp.StatusCode)
	}

	// Graceful CloseM3BHubs closes all open SSE connections cleanly
	httpx.CloseM3BHubs(env.srv)
	for i, cResp := range extraResps {
		_ = cResp.Body.Close()
		extraCancels[i]()
	}
}
