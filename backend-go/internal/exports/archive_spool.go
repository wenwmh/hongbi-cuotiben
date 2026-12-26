package exports

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
)

// ArchiveSpool isolates long student downloads from ordinary exports. One
// sequential render/transfer fits the 512 MiB core. The 313 MiB reference
// archive fits with headroom, and the two pools together hold at most
// 384 + 256 MiB on the work volume per core process.
type ArchiveSpool struct {
	manager *spoolManager
}

const ArchiveMaxBytes = 384 << 20

var (
	ErrSpoolUnavailable = errors.New("成绩单暂存目录不可用，请联系管理员")
	ErrSpoolSpace       = errors.New("暂存空间不足，请稍后重试")
)

func NewArchiveSpool(workDir string) *ArchiveSpool {
	if strings.TrimSpace(workDir) == "" {
		// Never inherit the ordinary export fallback to os.TempDir.
		return &ArchiveSpool{}
	}
	return &ArchiveSpool{manager: newSpoolManager(spoolConfig{
		dir:            filepath.Join(workDir, "feedback-spool"),
		maxBundleBytes: ArchiveMaxBytes,
		maxTotalBytes:  ArchiveMaxBytes,
		maxConcurrent:  1,
		maxPerUser:     1,
		waitTimeout:    -1,
	})}
}

func (a *ArchiveSpool) Open(ctx context.Context, user string) (*spoolFile, error) {
	if a.manager == nil {
		return nil, ErrSpoolUnavailable
	}
	sf, err := a.manager.Open(ctx, user)
	if err != nil {
		if errors.Is(err, ErrSpoolBudgetExhausted) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, err
		}
		return nil, fmt.Errorf("%w: %w", ErrSpoolUnavailable, err)
	}
	// Keep only the descriptor, so even SIGKILL frees the archive. On
	// Windows retain the manager's normal close/remove and stale sweep.
	if runtime.GOOS != "windows" {
		if err := sf.root.Remove(sf.name); err != nil {
			sf.Cleanup()
			return nil, fmt.Errorf("%w: %w", ErrSpoolUnavailable, err)
		}
		sf.name = ""
	}
	sf.checkSpace = checkArchiveSpace
	if err := sf.checkSpace(sf.file, 0); err != nil {
		sf.Cleanup()
		return nil, fmt.Errorf("%w: %w", ErrSpoolUnavailable, err)
	}
	return sf, nil
}

func IsSpaceError(err error) bool {
	return errors.Is(err, ErrSpoolSpace) || IsSpoolIOError(err) &&
		(errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) || errors.Is(err, syscall.EFBIG))
}

func IsSpoolIOError(err error) bool {
	return errors.Is(err, errSpoolWriteFailed) || errors.Is(err, ErrSpoolUnavailable)
}
