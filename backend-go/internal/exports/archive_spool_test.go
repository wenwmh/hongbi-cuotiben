package exports

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
)

func TestArchiveSpoolErrorOrigin(t *testing.T) {
	dial := os.NewSyscallError("connect", syscall.ECONNREFUSED)
	for _, err := range []error{
		&os.PathError{Op: "open", Path: "cached.pdf", Err: os.ErrNotExist},
		&os.PathError{Op: "write", Path: "cache", Err: syscall.ENOSPC},
		dial, &net.OpError{Op: "dial", Net: "tcp", Err: dial},
		context.Canceled, ErrSpoolBudgetExhausted,
	} {
		if IsSpoolIOError(err) || IsSpaceError(err) {
			t.Fatalf("misclassified external error: %v", err)
		}
	}
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := NewArchiveSpool(file).Open(context.Background(), "student")
	if !IsSpoolIOError(fmt.Errorf("open: %w", err)) || !errors.Is(err, ErrSpoolUnavailable) {
		t.Fatalf("missing spool error marker: %v", err)
	}
}

func TestArchiveSpoolCapacityAndCleanup(t *testing.T) {
	ctx := context.Background()
	if _, err := NewArchiveSpool("").Open(ctx, "student"); !errors.Is(err, ErrSpoolUnavailable) {
		t.Fatalf("missing work volume: %v", err)
	}
	work := t.TempDir()
	spool := NewArchiveSpool(work)
	dir := filepath.Join(work, "feedback-spool")
	sf, err := spool.Open(ctx, "student")
	if err != nil {
		t.Fatal(err)
	}
	defer sf.Cleanup()
	if sf.limit < 328407646 || sf.limit != spool.manager.maxTotalBytes || filepath.Dir(sf.file.Name()) != dir {
		t.Fatalf("unexpected archive policy or directory: %d %s", sf.limit, sf.file.Name())
	}
	if runtime.GOOS != "windows" {
		if _, err := os.Stat(sf.file.Name()); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("live spool should already be unlinked, got %v", err)
		}
	}
	for _, user := range []string{"student", "other"} {
		if _, err := spool.Open(ctx, user); !errors.Is(err, ErrSpoolBudgetExhausted) {
			t.Fatalf("concurrent request for %s: %v", user, err)
		}
	}
	sf.limit = 4
	if _, err := sf.Write([]byte("1234")); err != nil {
		t.Fatal(err)
	}
	if _, err := sf.Write([]byte("5")); !errors.Is(err, ErrBundleTooLarge) {
		t.Fatalf("overflow: %v", err)
	}
	if err := sf.file.Truncate(3); err != nil {
		t.Fatal(err)
	}
	if _, err := sf.Finalize(ctx); !errors.Is(err, errSpoolWriteFailed) {
		t.Fatalf("truncated spool: %v", err)
	}
	sf.Cleanup()
	sf.Cleanup()
	if spool.manager.inFlightBytes != 0 {
		t.Fatal("leaked byte reservation")
	}
	retry, err := spool.Open(ctx, "student")
	if err != nil {
		t.Fatal(err)
	}
	defer retry.Cleanup()
	retry.checkSpace = func(*os.File, int64) error { return syscall.ENOSPC }
	if _, err := retry.Write([]byte("payload")); !IsSpaceError(err) || !IsSpoolIOError(err) || retry.written != 0 {
		t.Fatalf("space check: %v", err)
	}
	if runtime.GOOS == "linux" {
		full, err := os.OpenFile("/dev/full", os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		_ = retry.file.Close()
		retry.file = full
		retry.checkSpace = nil
		if _, err := retry.Write([]byte("data")); !IsSpaceError(err) || !errors.Is(err, errSpoolWriteFailed) {
			t.Fatalf("actual ENOSPC: %v", err)
		}
	}
	retry.Cleanup()
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 || spool.manager.inFlightBytes != 0 {
		t.Fatalf("disk failure cleanup: entries=%v err=%v", entries, err)
	}
}
