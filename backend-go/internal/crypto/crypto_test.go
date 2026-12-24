package crypto

import (
	"encoding/json"
	"errors"
	"os/exec"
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

// TestCrossLanguageNodeSecurityInterop runs the exact legacy Node.js node:crypto
// wire-format implementation (scrypt 16384/8/1/64, AES-256-GCM iv||tag||ct, SHA-256 session ID)
// and verifies 100% bidirectional byte-level interoperability with Go crypto.
func TestCrossLanguageNodeSecurityInterop(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not found in PATH")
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
const crypto = require('node:crypto');
const input = JSON.parse(process.argv[1]);
const scryptAsync = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, dk) => e ? rej(e) : res(dk)));
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const dk = await scryptAsync(pw, salt);
  return salt.toString('hex') + ':' + dk.toString('hex');
}
async function verifyPassword(pw, stored) {
  const [sHex, kHex] = stored.split(':');
  const dk = await scryptAsync(pw, Buffer.from(sHex, 'hex'));
  return crypto.timingSafeEqual(dk, Buffer.from(kHex, 'hex'));
}
class SecretBox {
  constructor(hex) { this.key = Buffer.from(hex, 'hex'); }
  seal(plain, aad) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
  }
  open(blob, aad) {
    const buf = Buffer.from(blob, 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, buf.subarray(0, 12));
    d.setAAD(Buffer.from(aad, 'utf8'));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  }
}
const newSessionToken = () => crypto.randomBytes(32).toString('base64url');
const sessionId = (tok) => crypto.createHash('sha256').update(tok).digest('hex');

(async () => {
  const box = new SecretBox(input.keyHex);
  const verifyGoASCII = await verifyPassword(input.goPassASCII, input.goHashASCII);
  const verifyGoWrong = await verifyPassword(input.goPassASCII + 'x', input.goHashASCII);
  const verifyGoUTF8 = await verifyPassword(input.goPassUTF8, input.goHashUTF8);
  const nodeOpenedGoSecret = box.open(input.goSealed, input.goSecretAAD);
  const nodeTokenRegexOK = /^[\w-]{43}$/.test(input.goToken);
  const nodeComputedGoSID = sessionId(input.goToken);

  const nodePassASCII = 'Node_Generated_Pass_2026!';
  const nodePassUTF8 = '唯智学鉴-教师密码-2026!';
  const nodeHashASCII = await hashPassword(nodePassASCII);
  const nodeHashUTF8 = await hashPassword(nodePassUTF8);
  const nodeSecretPlain = 'sk-ant-node-secret-密钥-12345';
  const nodeSecretAAD = 'prov-uuid-node-002';
  const nodeSealed = box.seal(nodeSecretPlain, nodeSecretAAD);
  const nodeToken = newSessionToken();
  const nodeSessionID = sessionId(nodeToken);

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
