package providers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

func TestProviders_SecretBoxNodeGoBidirectionalInterop(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not available in PATH")
	}

	// Mock upstream that echoes back verified Authorization header
	var receivedAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"{\"ok\":true}"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
	}))
	defer upstream.Close()

	f := newFixture(t, netguard.Options{AllowLoopbackForTest: true})
	admin := f.seedUser("u-adm-interop", "admin_interop", "admin", "AdminInterop_123!")

	// Direction 1: Node seals a provider key using exact packages/grading-core/src/security.ts AES-256-GCM wire format
	// -> Insert directly into PG providers -> Go reads, decrypts, and probes upstream with exact plaintext key!
	nodePlain := "sk-node-sealed-secret-key-987654"
	nodeProvID := "prov-from-node-interop"
	sealScript := `
const { createCipheriv, randomBytes } = require('node:crypto');
const key = Buffer.from(process.argv[1], 'hex');
const iv = randomBytes(12);
const c = createCipheriv('aes-256-gcm', key, iv);
c.setAAD(Buffer.from(process.argv[3]));
const out = Buffer.concat([c.update(process.argv[2], 'utf8'), c.final()]);
process.stdout.write(Buffer.concat([iv, c.getAuthTag(), out]).toString('base64url'));
`
	nodeSealedBytes, err := exec.Command("node", "-e", sealScript, testEncKey, nodePlain, nodeProvID).CombinedOutput()
	if err != nil {
		t.Fatalf("node seal failed: %v (%s)", err, string(nodeSealedBytes))
	}
	nodeSealed := strings.TrimSpace(string(nodeSealedBytes))

	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, encrypted_key, shared, input_cost, output_cost, created_at)
		 VALUES ($1, 'u-adm-interop', 'Node Sealed', 'openai-completions', $2, 'gpt-5', 'off', $3, false, 1.0, 2.0, $4)`,
		nodeProvID, upstream.URL+"/v1", nodeSealed, time.Now().UTC(),
	)
	if err != nil {
		t.Fatalf("insert node-sealed provider: %v", err)
	}

	probeRec := f.doJSON(http.MethodPost, "/providers/"+nodeProvID+"/test", nil, admin)
	if probeRec.Code != http.StatusOK {
		t.Fatalf("Go probe of Node-sealed provider failed: %d %s", probeRec.Code, probeRec.Body.String())
	}
	if receivedAuth != "Bearer "+nodePlain {
		t.Fatalf("Go decrypted wrong key: got %q, want %q", receivedAuth, "Bearer "+nodePlain)
	}

	// Direction 2: Go creates a provider via POST /api/providers -> read encrypted_key from PG
	// -> Node decrypts with exact security.ts SecretBox.open() wire format and verifies match!
	goPlain := "sk-go-sealed-secret-key-abcdef123456"
	goCreateRec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name":    "Go Sealed",
		"api":     "openai-completions",
		"baseUrl": upstream.URL + "/v1",
		"model":   "gpt-5",
		"apiKey":  goPlain,
	}, admin)
	if goCreateRec.Code != http.StatusCreated {
		t.Fatalf("Go create provider failed: %d %s", goCreateRec.Code, goCreateRec.Body.String())
	}
	goProv := decode[providers.ProviderView](t, goCreateRec)

	var goSealed string
	if err := f.pg.Pool.QueryRow(context.Background(), `SELECT encrypted_key FROM providers WHERE id = $1`, goProv.ID).Scan(&goSealed); err != nil {
		t.Fatalf("query go-sealed cipher: %v", err)
	}

	openScript := `
const { createDecipheriv } = require('node:crypto');
const key = Buffer.from(process.argv[1], 'hex');
const b = Buffer.from(process.argv[2], 'base64url');
const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
d.setAAD(Buffer.from(process.argv[3]));
d.setAuthTag(b.subarray(12, 28));
process.stdout.write(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
`
	nodeOpenedBytes, err := exec.Command("node", "-e", openScript, testEncKey, goSealed, goProv.ID).CombinedOutput()
	if err != nil {
		t.Fatalf("node open failed: %v (%s)", err, string(nodeOpenedBytes))
	}
	if string(nodeOpenedBytes) != goPlain {
		t.Fatalf("Node decrypted wrong key: got %q, want %q", string(nodeOpenedBytes), goPlain)
	}
}
