package storage

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalFSRoundTripAndNestedAssetsLayout(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewLocalFS(dir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	ctx := context.Background()
	key := "originals/paper/p-123/0.pdf"
	want := []byte("%PDF-1.7 test payload")
	if err := fs.Put(ctx, key, want); err != nil {
		t.Fatalf("Put: %v", err)
	}
	got, err := fs.Get(ctx, key, DefaultMaxBytes)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("data mismatch: got %q want %q", got, want)
	}

	// Stream overwrite atomically
	streamKey := "pages/paper/p-123/full-1.jpg"
	streamData := []byte("jpeg-stream-bytes")
	if err := fs.PutStream(ctx, streamKey, bytes.NewReader(streamData), 1024); err != nil {
		t.Fatalf("PutStream: %v", err)
	}
	gotStream, err := fs.Get(ctx, streamKey, 1024)
	if err != nil || !bytes.Equal(gotStream, streamData) {
		t.Fatalf("Get stream mismatch: got %q err=%v", gotStream, err)
	}

	// Byte budget exceeded
	if _, err := fs.Get(ctx, streamKey, 5); !errors.Is(err, ErrByteBudget) {
		t.Fatalf("expected ErrByteBudget, got %v", err)
	}

	// Idempotent delete
	if err := fs.Delete(ctx, key); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if err := fs.Delete(ctx, key); err != nil {
		t.Fatalf("second Delete should be idempotent, got %v", err)
	}
	if _, err := fs.Get(ctx, key, 1024); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
}

func TestLocalFSRejectsTraversalAndSymlinkEscape(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	secretFile := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("top-secret"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}

	fs, err := NewLocalFS(dir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	ctx := context.Background()

	badKeys := []string{
		"",
		"../secret.txt",
		"a/../b.txt",
		"/etc/passwd",
		"a//b.txt",
		".hidden/file.txt",
		"dir\\file.txt",
		"bad\x00key.txt",
		strings.Repeat("a", 481),
	}
	for _, k := range badKeys {
		if err := fs.Put(ctx, k, []byte("x")); !errors.Is(err, ErrInvalidKey) {
			t.Fatalf("Put(%q) expected ErrInvalidKey, got %v", k, err)
		}
		if _, err := fs.Get(ctx, k, 1024); !errors.Is(err, ErrInvalidKey) {
			t.Fatalf("Get(%q) expected ErrInvalidKey, got %v", k, err)
		}
	}

	// Create symlink pointing outside storage root and verify rejection
	linkFile := filepath.Join(dir, "escape.txt")
	if err := os.Symlink(secretFile, linkFile); err != nil {
		t.Fatalf("create file symlink: %v", err)
	}
	if _, err := fs.Get(ctx, "escape.txt", 1024); !errors.Is(err, ErrSymlinkViolation) {
		t.Fatalf("expected ErrSymlinkViolation for file symlink, got %v", err)
	}

	linkDir := filepath.Join(dir, "escapedir")
	if err := os.Symlink(outside, linkDir); err != nil {
		t.Fatalf("create dir symlink: %v", err)
	}
	if _, err := fs.Get(ctx, "escapedir/secret.txt", 1024); !errors.Is(err, ErrSymlinkViolation) {
		t.Fatalf("expected ErrSymlinkViolation for dir symlink, got %v", err)
	}
	if err := fs.Put(ctx, "escapedir/pwn.txt", []byte("x")); !errors.Is(err, ErrSymlinkViolation) {
		t.Fatalf("expected ErrSymlinkViolation for Put through dir symlink, got %v", err)
	}
	if err := fs.Put(ctx, "escape.txt", []byte("x")); !errors.Is(err, ErrSymlinkViolation) {
		t.Fatalf("expected ErrSymlinkViolation for Put over file symlink, got %v", err)
	}

	// Non-regular target (directory) must be rejected by Get with ErrSymlinkViolation.
	subDir := filepath.Join(dir, "real_dir")
	if err := os.Mkdir(subDir, 0o700); err != nil {
		t.Fatalf("mkdir real_dir: %v", err)
	}
	if _, err := fs.Get(ctx, "real_dir", 1024); !errors.Is(err, ErrSymlinkViolation) {
		t.Fatalf("expected ErrSymlinkViolation when Get targets directory, got %v", err)
	}

	// PutStream enforces maxBytes and cleans up temporary files on budget violation.
	oversized := bytes.Repeat([]byte("A"), 2048)
	if err := fs.PutStream(ctx, "streams/over.bin", bytes.NewReader(oversized), 512); !errors.Is(err, ErrByteBudget) {
		t.Fatalf("expected ErrByteBudget from PutStream, got %v", err)
	}
	entries, err := os.ReadDir(filepath.Join(dir, "streams"))
	if err != nil {
		t.Fatalf("readdir streams: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected zero leftover tmp files after PutStream budget failure, found %d", len(entries))
	}
}
