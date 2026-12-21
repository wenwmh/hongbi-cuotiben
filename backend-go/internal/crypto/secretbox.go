package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
)

const (
	gcmNonceSize = 12
	gcmTagSize   = 16
	minBlobSize  = gcmNonceSize + gcmTagSize
)

// SecretBox encrypts and decrypts provider API keys using AES-256-GCM with AAD context.
// Wire format: base64url_raw(iv[12] || tag[16] || ciphertext),
// 100% byte-compatible with packages/grading-core/src/security.ts SecretBox.
type SecretBox struct {
	aead cipher.AEAD
}

// NewSecretBox constructs a SecretBox from a 64-character hex string (32 bytes).
func NewSecretBox(keyHex string) (*SecretBox, error) {
	if len(keyHex) != 64 {
		return nil, errors.New("KEY_ENCRYPTION_KEY must be 32 bytes in hex")
	}
	for i := 0; i < len(keyHex); i++ {
		c := keyHex[i]
		valid := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !valid {
			return nil, errors.New("KEY_ENCRYPTION_KEY must be 32 bytes in hex")
		}
	}
	key, err := hex.DecodeString(keyHex)
	if err != nil {
		return nil, errors.New("KEY_ENCRYPTION_KEY must be 32 bytes in hex")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("init aes cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("init aes-gcm: %w", err)
	}
	return &SecretBox{aead: aead}, nil
}

// Seal encrypts plaintext with the given AAD context (e.g. provider.id).
// Rearranges Go's (ciphertext || tag) into Node's (iv[12] || tag[16] || ciphertext).
func (b *SecretBox) Seal(plaintext, aad string) (string, error) {
	iv := make([]byte, gcmNonceSize)
	if _, err := io.ReadFull(rand.Reader, iv); err != nil {
		return "", fmt.Errorf("generate gcm iv: %w", err)
	}
	sealed := b.aead.Seal(nil, iv, []byte(plaintext), []byte(aad))
	ctLen := len(sealed) - gcmTagSize
	ciphertext := sealed[:ctLen]
	tag := sealed[ctLen:]

	wire := make([]byte, 0, minBlobSize+ctLen)
	wire = append(wire, iv...)
	wire = append(wire, tag...)
	wire = append(wire, ciphertext...)
	return base64.RawURLEncoding.EncodeToString(wire), nil
}

// Open decrypts a base64url blob produced by Go or Node SecretBox.seal(value, context).
func (b *SecretBox) Open(encoded, aad string) (string, error) {
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return "", fmt.Errorf("decode secretbox base64url: %w", err)
	}
	if len(raw) < minBlobSize {
		return "", errors.New("invalid secretbox payload: truncated")
	}
	iv := raw[:gcmNonceSize]
	tag := raw[gcmNonceSize:minBlobSize]
	ciphertext := raw[minBlobSize:]

	goInput := make([]byte, 0, len(ciphertext)+gcmTagSize)
	goInput = append(goInput, ciphertext...)
	goInput = append(goInput, tag...)

	plain, err := b.aead.Open(nil, iv, goInput, []byte(aad))
	if err != nil {
		return "", fmt.Errorf("decrypt secretbox: %w", err)
	}
	return string(plain), nil
}
