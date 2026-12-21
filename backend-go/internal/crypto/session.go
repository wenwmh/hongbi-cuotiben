package crypto

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
)

const (
	SessionCookieName    = "hongbi_session"
	SessionTTLSeconds    = 7 * 86400
	sessionTokenBytes    = 32
	sessionTokenEncodedL = 43
)

// NewSessionToken generates a 32-byte random base64url (unpadded, 43-char) session token,
// byte-identical to packages/grading-core/src/security.ts newSessionToken().
func NewSessionToken() (string, error) {
	raw := make([]byte, sessionTokenBytes)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		return "", fmt.Errorf("generate session token: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

// SessionID hashes a raw session token with SHA-256 and returns lowercase hex (64 chars),
// matching sessions.id written by apps/api/src/index.ts.
func SessionID(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// IsValidSessionToken checks /^[w-]{43}$/ ([A-Za-z0-9_-]{43}), matching apps/api/src/index.ts.
func IsValidSessionToken(token string) bool {
	if len(token) != sessionTokenEncodedL {
		return false
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		ok := (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}
