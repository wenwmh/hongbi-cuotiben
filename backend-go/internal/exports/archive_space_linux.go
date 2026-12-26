package exports

import (
	"os"
	"syscall"
)

func checkArchiveSpace(file *os.File, upcoming int64) error {
	var stat syscall.Statfs_t
	if err := syscall.Fstatfs(int(file.Fd()), &stat); err != nil {
		return os.NewSyscallError("fstatfs", err)
	}
	// Leave room for ordinary exports and other users of the work volume.
	const reserve = 256 << 20
	if stat.Bavail*uint64(stat.Bsize) < uint64(reserve+upcoming) {
		return ErrSpoolSpace
	}
	return nil
}
