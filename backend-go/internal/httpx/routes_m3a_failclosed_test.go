package httpx

import (
	"context"
	"net/http"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestM3ABridge_TakeAILimitFailsClosedOnMissingUserOrDBError_PG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()

	pool2, err := db.NewPool(ctx, db.PoolConfig{
		DatabaseURL:        pg.DBURL,
		MaxConns:           2,
		MinConns:           0,
		StatementTimeoutMs: 5000,
	})
	if err != nil {
		t.Fatalf("NewPool: %v", err)
	}
	defer pool2.Close()

	box, err := crypto.NewSecretBox("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc")
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	srv, err := NewServer(ServerDeps{
		Config: &config.Config{
			PublicOrigin:     "https://hongbi.test",
			CookieSecure:     true,
			Brand:            config.DefaultBrandConfig,
			KeyEncryptionKey: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		},
		Pool:                   pool2,
		Box:                    box,
		SkipGlobalRouteModules: true,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	b := &m3aBridge{s: srv}

	// 1. Unknown user ID must fail closed with 403 Forbidden (never nil).
	if err := b.TakeAILimit("non-existent-student-id"); err == nil {
		t.Fatal("expected TakeAILimit to fail closed for unknown user, got nil")
	} else if appErr, ok := err.(*AppError); !ok || appErr.Status != http.StatusForbidden {
		t.Fatalf("expected 403 AppError for unknown user, got %T %v", err, err)
	}

	// 2. Closed/broken DB pool must fail closed with 503 Service Unavailable (never nil fail-open!).
	pool2.Close()
	if err := b.TakeAILimit("any-student-id"); err == nil {
		t.Fatal("expected TakeAILimit to fail closed when DB pool fails, got nil")
	} else if appErr, ok := err.(*AppError); !ok || appErr.Status != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 AppError when DB pool fails, got %T %v", err, err)
	}
}
