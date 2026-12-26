// Command reset-vnext-schema rebuilds a dedicated, local vNext test database.
package main

import (
	"context"
	"log"
	"os"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/migrate"
)

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if err := migrate.ResetVNextSchema(ctx, os.Getenv("HONGBI_VNEXT_TEST_DATABASE_URL")); err != nil {
		log.Fatal(err)
	}
	log.Print("vNext test schema initialized")
}
