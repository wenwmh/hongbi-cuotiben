package crypto

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"

	"golang.org/x/crypto/scrypt"
)

const (
	scryptN      = 16384
	scryptR      = 8
	scryptP      = 1
	scryptKeyLen = 64
	saltLen      = 16

	// MaxPasswordBytes bounds scrypt input bytes to prevent CPU/memory DoS on oversized inputs.
	MaxPasswordBytes = 1024
)

var ErrPasswordTooLong = errors.New("password exceeds maximum byte length")

// HashPassword hashes a plaintext password with scrypt (N=16384, r=8, p=1, keyLen=64),
// returning lowercase "<32-hex-salt>:<128-hex-key>" byte-compatible with @hongbi/grading-core.
func HashPassword(password string) (string, error) {
	if len(password) > MaxPasswordBytes {
		return "", ErrPasswordTooLong
	}
	salt := make([]byte, saltLen)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return "", fmt.Errorf("generate scrypt salt: %w", err)
	}
	derived, err := scrypt.Key([]byte(password), salt, scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return "", fmt.Errorf("derive scrypt key: %w", err)
	}
	return hex.EncodeToString(salt) + ":" + hex.EncodeToString(derived), nil
}

// VerifyPassword verifies a plaintext password against a stored "<32-hex-salt>:<128-hex-key>" hash
// using constant-time comparison, strictly matching packages/grading-core/src/security.ts.
func VerifyPassword(password, storedHash string) (bool, error) {
	if len(password) > MaxPasswordBytes {
		return false, ErrPasswordTooLong
	}
	if !isValidHashFormat(storedHash) {
		return false, nil
	}
	salt, err := hex.DecodeString(storedHash[:32])
	if err != nil {
		return false, nil
	}
	expected, err := hex.DecodeString(storedHash[33:])
	if err != nil {
		return false, nil
	}
	derived, err := scrypt.Key([]byte(password), salt, scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return false, fmt.Errorf("verify scrypt key: %w", err)
	}
	return subtle.ConstantTimeCompare(derived, expected) == 1, nil
}

// isValidHashFormat checks /^[da-f]{32}:[da-f]{128}$/ (lowercase hex only).
func isValidHashFormat(s string) bool {
	if len(s) != 32+1+128 || s[32] != ':' {
		return false
	}
	for i := 0; i < len(s); i++ {
		if i == 32 {
			continue
		}
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}
