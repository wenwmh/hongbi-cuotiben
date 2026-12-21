package crypto

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const testKeyHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func TestPasswordAndSecretBoxUnitGuards(t *testing.T) {
	h, err := HashPassword("CorrectHorseBatteryStaple!")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	if len(h) != 161 || h[32] != ':' {
		t.Fatalf("unexpected hash layout: len=%d", len(h))
	}
	ok, err := VerifyPassword("CorrectHorseBatteryStaple!", h)
	if err != nil || !ok {
		t.Fatalf("VerifyPassword expected true, got ok=%v err=%v", ok, err)
	}
	ok, err = VerifyPassword("wrong-password", h)
	if err != nil || ok {
		t.Fatalf("VerifyPassword wrong pass expected false, got ok=%v err=%v", ok, err)
	}
	// Uppercase hex must be rejected matching Node /^[\da-f]{32}:[\da-f]{128}$/
	ok, err = VerifyPassword("CorrectHorseBatteryStaple!", strings.ToUpper(h))
	if err != nil || ok {
		t.Fatalf("expected uppercase hex hash rejection, got ok=%v err=%v", ok, err)
	}

	if _, err := NewSecretBox("short"); err == nil {
		t.Fatal("expected error for short KEY_ENCRYPTION_KEY")
	}
	box, err := NewSecretBox(testKeyHex)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	sealed, err := box.Seal("sk-live-secret-key-中文", "provider-123")
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	plain, err := box.Open(sealed, "provider-123")
	if err != nil || plain != "sk-live-secret-key-中文" {
		t.Fatalf("Open mismatch: plain=%q err=%v", plain, err)
	}
	if _, err := box.Open(sealed, "provider-other"); err == nil {
		t.Fatal("expected AAD mismatch to fail Open")
	}
	// Empty plaintext must roundtrip (28-byte wire payload: 12B IV + 16B tag)
	emptySealed, err := box.Seal("", "empty-aad")
	if err != nil {
		t.Fatalf("Seal empty: %v", err)
	}
	emptyPlain, err := box.Open(emptySealed, "empty-aad")
	if err != nil || emptyPlain != "" {
		t.Fatalf("Open empty mismatch: plain=%q err=%v", emptyPlain, err)
	}
}

// TestCrossLanguageNodeSecurityInterop runs the ACTUAL packages/grading-core/src/security.ts
// implementation in Node.js and verifies 100% bidirectional byte-level interoperability
// for scrypt password hashing, AES-256-GCM SecretBox, and hongbi_session SHA-256 tokens.
func TestCrossLanguageNodeSecurityInterop(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not found in PATH")
	}

	securityTSPath := locateSecurityTS(t)
	rawTS, err := os.ReadFile(securityTSPath)
	if err != nil {
		t.Fatalf("read security.ts: %v", err)
	}
	src := string(rawTS)
	idx := strings.Index(src, "export class LoginLimiter")
	if idx < 0 {
		t.Fatalf("could not locate LoginLimiter marker in %s", securityTSPath)
	}
	var filtered []string
	for _, line := range strings.Split(src[:idx], "\n") {
		if strings.Contains(line, "undici") || strings.Contains(line, "ipaddr") || strings.Contains(line, "dns/promises") {
			continue
		}
		filtered = append(filtered, line)
	}
	tmpDir := t.TempDir()
	mtsPath := filepath.Join(tmpDir, "security_extract.mts")
	if err := os.WriteFile(mtsPath, []byte(strings.Join(filtered, "\n")), 0o600); err != nil {
		t.Fatalf("write extracted security.mts: %v", err)
	}

	// Prepare Go-generated artifacts to verify inside Node.
	goPassASCII := "Go_Generated_Pass_2026!"
	goPassUTF8 := "红笔错题本-密码-🚀-2026"
	goHashASCII, err := HashPassword(goPassASCII)
	if err != nil {
		t.Fatalf("Go HashPassword ASCII: %v", err)
	}
	goHashUTF8, err := HashPassword(goPassUTF8)
	if err != nil {
		t.Fatalf("Go HashPassword UTF8: %v", err)
	}
	box, err := NewSecretBox(testKeyHex)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	goSecretPlain := "sk-proj-go-secret-密钥-998877"
	goSecretAAD := "prov-uuid-go-001"
	goSealed, err := box.Seal(goSecretPlain, goSecretAAD)
	if err != nil {
		t.Fatalf("Go Seal: %v", err)
	}
	goToken, err := NewSessionToken()
	if err != nil {
		t.Fatalf("Go NewSessionToken: %v", err)
	}
	goSessionID := SessionID(goToken)

	inputJSON, err := json.Marshal(map[string]string{
		"mtsPath":       mtsPath,
		"keyHex":        testKeyHex,
		"goPassASCII":   goPassASCII,
		"goHashASCII":   goHashASCII,
		"goPassUTF8":    goPassUTF8,
		"goHashUTF8":    goHashUTF8,
		"goSecretPlain": goSecretPlain,
		"goSecretAAD":   goSecretAAD,
		"goSealed":      goSealed,
		"goToken":       goToken,
		"goSessionID":   goSessionID,
	})
	if err != nil {
		t.Fatalf("marshal interop input: %v", err)
	}

	nodeScript := `
const { pathToFileURL } = require('node:url');
const input = JSON.parse(process.argv[1]);
(async () => {
  const sec = await import(pathToFileURL(input.mtsPath).href);
  const box = new sec.SecretBox(input.keyHex);

  // 1. Verify Go-generated artifacts using actual Node security.ts
  const verifyGoASCII = await sec.verifyPassword(input.goPassASCII, input.goHashASCII);
  const verifyGoWrong = await sec.verifyPassword(input.goPassASCII + 'x', input.goHashASCII);
  const verifyGoUTF8 = await sec.verifyPassword(input.goPassUTF8, input.goHashUTF8);
  const nodeOpenedGoSecret = box.open(input.goSealed, input.goSecretAAD);
  const nodeTokenRegexOK = /^[\w-]{43}$/.test(input.goToken);
  const nodeComputedGoSID = sec.sessionId(input.goToken);

  // 2. Generate Node artifacts for Go to verify
  const nodePassASCII = 'Node_Generated_Pass_2026!';
  const nodePassUTF8 = '唯智学鉴-教师密码-2026!';
  const nodeHashASCII = await sec.hashPassword(nodePassASCII);
  const nodeHashUTF8 = await sec.hashPassword(nodePassUTF8);
  const nodeSecretPlain = 'sk-ant-node-secret-密钥-12345';
  const nodeSecretAAD = 'prov-uuid-node-002';
  const nodeSealed = box.seal(nodeSecretPlain, nodeSecretAAD);
  const nodeToken = sec.newSessionToken();
  const nodeSessionID = sec.sessionId(nodeToken);

  process.stdout.write(JSON.stringify({
    verifyGoASCII,
    verifyGoWrong,
    verifyGoUTF8,
    nodeOpenedGoSecret,
    nodeTokenRegexOK,
    nodeComputedGoSID,
    nodePassASCII,
    nodePassUTF8,
    nodeHashASCII,
    nodeHashUTF8,
    nodeSecretPlain,
    nodeSecretAAD,
    nodeSealed,
    nodeToken,
    nodeSessionID,
  }));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`
	cmd := exec.Command(nodeBin, "--no-warnings", "-e", nodeScript, string(inputJSON))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node interop execution failed: %v\noutput: %s", err, string(out))
	}

	var res struct {
		VerifyGoASCII      bool   `json:"verifyGoASCII"`
		VerifyGoWrong      bool   `json:"verifyGoWrong"`
		VerifyGoUTF8       bool   `json:"verifyGoUTF8"`
		NodeOpenedGoSecret string `json:"nodeOpenedGoSecret"`
		NodeTokenRegexOK   bool   `json:"nodeTokenRegexOK"`
		NodeComputedGoSID  string `json:"nodeComputedGoSID"`
		NodePassASCII      string `json:"nodePassASCII"`
		NodePassUTF8       string `json:"nodePassUTF8"`
		NodeHashASCII      string `json:"nodeHashASCII"`
		NodeHashUTF8       string `json:"nodeHashUTF8"`
		NodeSecretPlain    string `json:"nodeSecretPlain"`
		NodeSecretAAD      string `json:"nodeSecretAAD"`
		NodeSealed         string `json:"nodeSealed"`
		NodeToken          string `json:"nodeToken"`
		NodeSessionID      string `json:"nodeSessionID"`
	}
	if err := json.Unmarshal(out, &res); err != nil {
		t.Fatalf("parse node interop json: %v\nraw: %s", err, string(out))
	}

	// Assert Go -> Node direction
	if !res.VerifyGoASCII || res.VerifyGoWrong || !res.VerifyGoUTF8 {
		t.Fatalf("Go->Node password verification failed: %+v", res)
	}
	if res.NodeOpenedGoSecret != goSecretPlain {
		t.Fatalf("Go->Node SecretBox mismatch: got %q want %q", res.NodeOpenedGoSecret, goSecretPlain)
	}
	if !res.NodeTokenRegexOK || res.NodeComputedGoSID != goSessionID {
		t.Fatalf("Go->Node session token mismatch: regex=%v got=%s want=%s",
			res.NodeTokenRegexOK, res.NodeComputedGoSID, goSessionID)
	}

	// Assert Node -> Go direction
	if ok, err := VerifyPassword(res.NodePassASCII, res.NodeHashASCII); err != nil || !ok {
		t.Fatalf("Node->Go ASCII password failed: ok=%v err=%v", ok, err)
	}
	if ok, err := VerifyPassword(res.NodePassASCII+"bad", res.NodeHashASCII); err != nil || ok {
		t.Fatalf("Node->Go wrong password should be false: ok=%v err=%v", ok, err)
	}
	if ok, err := VerifyPassword(res.NodePassUTF8, res.NodeHashUTF8); err != nil || !ok {
		t.Fatalf("Node->Go UTF8 password failed: ok=%v err=%v", ok, err)
	}
	goOpenedNodeSecret, err := box.Open(res.NodeSealed, res.NodeSecretAAD)
	if err != nil || goOpenedNodeSecret != res.NodeSecretPlain {
		t.Fatalf("Node->Go SecretBox failed: plain=%q err=%v", goOpenedNodeSecret, err)
	}
	if _, err := box.Open(res.NodeSealed, "wrong-aad"); err == nil {
		t.Fatal("Node->Go SecretBox with wrong AAD must fail")
	}
	if !IsValidSessionToken(res.NodeToken) {
		t.Fatalf("Node session token failed Go validation: %q", res.NodeToken)
	}
	if got := SessionID(res.NodeToken); got != res.NodeSessionID {
		t.Fatalf("Node->Go sessionId mismatch: got %s want %s", got, res.NodeSessionID)
	}
}

func TestPasswordMaxBytesProtection(t *testing.T) {
	tooLong := strings.Repeat("a", MaxPasswordBytes+1)
	if _, err := HashPassword(tooLong); !errors.Is(err, ErrPasswordTooLong) {
		t.Fatalf("HashPassword oversized expected ErrPasswordTooLong, got %v", err)
	}
	validHash, err := HashPassword("ValidPassword123!")
	if err != nil {
		t.Fatalf("HashPassword valid: %v", err)
	}
	if ok, err := VerifyPassword(tooLong, validHash); ok || !errors.Is(err, ErrPasswordTooLong) {
		t.Fatalf("VerifyPassword oversized expected (false, ErrPasswordTooLong), got (%v, %v)", ok, err)
	}
}

func locateSecurityTS(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve test file path")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", "packages", "grading-core", "src", "security.ts"))
}
