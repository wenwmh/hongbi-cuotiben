package exports

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	// DefaultMaxConcurrentSpools caps simultaneous on-disk export spools globally.
	DefaultMaxConcurrentSpools = 4
	// DefaultMaxPerUserSpools caps simultaneous active spools per authenticated actor.
	DefaultMaxPerUserSpools = 2
	// DefaultMaxSpoolTotalBytes caps aggregate in-flight bytes for ordinary exports (256 MiB).
	DefaultMaxSpoolTotalBytes int64 = 256 * 1024 * 1024
	// DefaultSpoolWaitTimeout absorbs brief concurrent export bursts before returning 503.
	DefaultSpoolWaitTimeout = 1500 * time.Millisecond

	spoolRetryAfterSec       = 5
	spoolChunkWriteTimeout   = 20 * time.Second
	spoolMaxTransferDuration = 5 * time.Minute
	orphanSpoolMaxAge        = 30 * time.Minute
	orphanSweepInterval      = 15 * time.Minute
)

type spoolConfig struct {
	dir            string
	maxBundleBytes int64
	maxConcurrent  int
	maxPerUser     int
	maxTotalBytes  int64
	waitTimeout    time.Duration
}

type spoolManager struct {
	dir            string
	maxBundleBytes int64
	maxConcurrent  int
	maxPerUser     int
	maxTotalBytes  int64
	waitTimeout    time.Duration
	sem            chan struct{}

	mu            sync.Mutex
	inFlightBytes int64
	byUser        map[string]int
	lastSweep     time.Time
}

func newSpoolManager(cfg spoolConfig) *spoolManager {
	cleanDir := strings.TrimSpace(cfg.dir)
	if cleanDir == "" {
		cleanDir = filepath.Join(os.TempDir(), "hongbi-exports-spool")
	}
	if abs, err := filepath.Abs(cleanDir); err == nil {
		cleanDir = abs
	}
	maxBundle := cfg.maxBundleBytes
	if maxBundle <= 0 {
		maxBundle = MaxBundleBytes
	}
	maxConc := cfg.maxConcurrent
	if maxConc <= 0 {
		maxConc = DefaultMaxConcurrentSpools
	}
	maxPerUser := cfg.maxPerUser
	if maxPerUser <= 0 {
		maxPerUser = DefaultMaxPerUserSpools
	}
	if maxPerUser > maxConc {
		maxPerUser = maxConc
	}
	maxTotal := cfg.maxTotalBytes
	if maxTotal <= 0 {
		maxTotal = DefaultMaxSpoolTotalBytes
	}
	waitTimeout := cfg.waitTimeout
	if waitTimeout == 0 {
		waitTimeout = DefaultSpoolWaitTimeout
	}
	if waitTimeout < 0 {
		waitTimeout = 0
	}

	now := time.Now()
	sweepOrphanFiles(cleanDir, "export-", ".tmp", orphanSpoolMaxAge, now)
	return &spoolManager{
		dir:            cleanDir,
		maxBundleBytes: maxBundle,
		maxConcurrent:  maxConc,
		maxPerUser:     maxPerUser,
		maxTotalBytes:  maxTotal,
		waitTimeout:    waitTimeout,
		sem:            make(chan struct{}, maxConc),
		byUser:         make(map[string]int),
		lastSweep:      now,
	}
}

func openSpoolRoot(dir string) (*os.Root, error) {
	if st, err := os.Lstat(dir); err == nil {
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return nil, storage.ErrSymlinkViolation
		}
	} else if errors.Is(err, os.ErrNotExist) {
		if mkErr := os.MkdirAll(dir, 0o750); mkErr != nil {
			return nil, fmt.Errorf("create export spool dir: %w", mkErr)
		}
		st, stErr := os.Lstat(dir)
		if stErr != nil {
			return nil, stErr
		}
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return nil, storage.ErrSymlinkViolation
		}
	} else {
		return nil, err
	}
	return os.OpenRoot(dir)
}

// sweepOrphanFiles deletes stale files matching prefix/suffix inside dir using os.OpenRoot
// so symlink traps inside a shared work volume cannot escape dir.
func sweepOrphanFiles(dir, prefix, suffix string, maxAge time.Duration, now time.Time) {
	st, err := os.Lstat(dir)
	if err != nil || st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
		return
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return
	}
	defer root.Close()

	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := now.Add(-maxAge)
	for _, entry := range entries {
		name := entry.Name()
		if (prefix != "" && !strings.HasPrefix(name, prefix)) || (suffix != "" && !strings.HasSuffix(name, suffix)) {
			continue
		}
		lst, lErr := root.Lstat(name)
		if lErr != nil || lst.Mode()&os.ModeSymlink != 0 || !lst.Mode().IsRegular() {
			continue
		}
		if maxAge <= 0 || lst.ModTime().Before(cutoff) {
			_ = root.Remove(name)
		}
	}
}

func (m *spoolManager) maybeSweep() {
	now := time.Now()
	m.mu.Lock()
	due := now.Sub(m.lastSweep) >= orphanSweepInterval
	if due {
		m.lastSweep = now
	}
	m.mu.Unlock()
	if due {
		sweepOrphanFiles(m.dir, "export-", ".tmp", orphanSpoolMaxAge, now)
	}
}

func (m *spoolManager) Open(ctx context.Context, userKey string) (*spoolFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m.maybeSweep()

	if userKey != "" && m.maxPerUser > 0 {
		m.mu.Lock()
		if m.byUser[userKey] >= m.maxPerUser {
			m.mu.Unlock()
			return nil, ErrSpoolBudgetExhausted
		}
		m.byUser[userKey]++
		m.mu.Unlock()
	}
	rollbackUser := func() {
		if userKey == "" || m.maxPerUser <= 0 {
			return
		}
		m.mu.Lock()
		if m.byUser[userKey] <= 1 {
			delete(m.byUser, userKey)
		} else {
			m.byUser[userKey]--
		}
		m.mu.Unlock()
	}

	acquired := false
	select {
	case m.sem <- struct{}{}:
		acquired = true
	default:
	}
	if !acquired {
		if m.waitTimeout <= 0 {
			rollbackUser()
			return nil, ErrSpoolBudgetExhausted
		}
		timer := time.NewTimer(m.waitTimeout)
		defer timer.Stop()
		select {
		case m.sem <- struct{}{}:
		case <-ctx.Done():
			rollbackUser()
			return nil, ctx.Err()
		case <-timer.C:
			rollbackUser()
			return nil, ErrSpoolBudgetExhausted
		}
	}

	m.mu.Lock()
	saturated := m.inFlightBytes >= m.maxTotalBytes
	m.mu.Unlock()
	if saturated {
		<-m.sem
		rollbackUser()
		return nil, ErrSpoolBudgetExhausted
	}

	root, err := openSpoolRoot(m.dir)
	if err != nil {
		<-m.sem
		rollbackUser()
		return nil, err
	}
	name := "export-" + uuid.NewString() + ".tmp"
	f, err := root.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		_ = root.Close()
		<-m.sem
		rollbackUser()
		return nil, fmt.Errorf("create export spool file: %w", err)
	}
	return &spoolFile{
		ctx:     ctx,
		mgr:     m,
		root:    root,
		name:    name,
		userKey: userKey,
		file:    f,
		limit:   m.maxBundleBytes,
	}, nil
}

type spoolFile struct {
	ctx            context.Context
	mgr            *spoolManager
	root           *os.Root
	name           string
	userKey        string
	file           *os.File
	limit          int64
	written        int64
	reserved       int64
	cleaned        bool
	checkSpace     func(*os.File, int64) error
	nextSpaceCheck int64
}

func (sf *spoolFile) Write(p []byte) (int, error) {
	if err := sf.ctx.Err(); err != nil {
		return 0, err
	}
	if len(p) == 0 {
		return 0, nil
	}
	want := int64(len(p))
	if want > sf.limit-sf.written {
		return 0, ErrBundleTooLarge
	}

	if sf.checkSpace != nil && sf.written+want > sf.nextSpaceCheck {
		const interval = 4 << 20
		if err := sf.checkSpace(sf.file, max(want, interval)); err != nil {
			return 0, fmt.Errorf("%w: %w", errSpoolWriteFailed, err)
		}
		sf.nextSpaceCheck = sf.written + max(want, interval)
	}

	sf.mgr.mu.Lock()
	if sf.mgr.inFlightBytes+want > sf.mgr.maxTotalBytes {
		sf.mgr.mu.Unlock()
		return 0, ErrSpoolBudgetExhausted
	}
	sf.mgr.inFlightBytes += want
	sf.mgr.mu.Unlock()
	sf.reserved += want

	n, err := sf.file.Write(p)
	sf.written += int64(n)
	if err != nil {
		return n, fmt.Errorf("%w: %w", errSpoolWriteFailed, err)
	}
	return n, nil
}

func (sf *spoolFile) Finalize(ctx context.Context) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	// Surface delayed allocation failures before sending success headers.
	if err := sf.file.Sync(); err != nil {
		return 0, fmt.Errorf("%w: %w", errSpoolWriteFailed, err)
	}
	st, err := sf.file.Stat()
	if err != nil {
		return 0, fmt.Errorf("%w: %w", errSpoolWriteFailed, err)
	}
	size := st.Size()
	if size > sf.limit {
		return 0, ErrBundleTooLarge
	}
	if size != sf.written {
		return 0, errSpoolWriteFailed
	}
	if _, err := sf.file.Seek(0, io.SeekStart); err != nil {
		return 0, fmt.Errorf("%w: %w", errSpoolWriteFailed, err)
	}
	return size, nil
}

func (sf *spoolFile) Cleanup() {
	if sf == nil || sf.cleaned {
		return
	}
	sf.cleaned = true
	if sf.file != nil {
		_ = sf.file.Close()
		sf.file = nil
	}
	if sf.root != nil {
		if sf.name != "" {
			_ = sf.root.Remove(sf.name)
			sf.name = ""
		}
		_ = sf.root.Close()
		sf.root = nil
	}
	sf.mgr.mu.Lock()
	sf.mgr.inFlightBytes -= sf.reserved
	if sf.mgr.inFlightBytes < 0 {
		sf.mgr.inFlightBytes = 0
	}
	if sf.userKey != "" && sf.mgr.maxPerUser > 0 {
		if sf.mgr.byUser[sf.userKey] <= 1 {
			delete(sf.mgr.byUser, sf.userKey)
		} else {
			sf.mgr.byUser[sf.userKey]--
		}
	}
	sf.mgr.mu.Unlock()
	sf.reserved = 0
	<-sf.mgr.sem
}
