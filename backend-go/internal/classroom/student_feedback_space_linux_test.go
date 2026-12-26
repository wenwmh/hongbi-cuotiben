package classroom_test

import (
	"bytes"
	"syscall"
	"testing"
)

// In the Compose smoke run /tmp is a real 64 MiB tmpfs. Deliberately
// misconfigure only this fixture to exercise admission on a tiny volume.
func TestArchiveSmallVolume_PG16(t *testing.T) {
	dir := t.TempDir()
	var stat syscall.Statfs_t
	if err := syscall.Statfs(dir, &stat); err != nil {
		t.Fatal(err)
	}
	if stat.Bavail*uint64(stat.Bsize) >= 256<<20 {
		t.Skip("requires a small tmpfs")
	}
	u := setupUXClass(t, classroomFixtureAt(t, false, dir, ""))
	u.report("测验", "student_one", "returned", true, false, 0)
	for range 2 {
		resp := u.get(u.archivePath(), u.student, 503)
		if !bytes.Contains(resp.Body.Bytes(), []byte("暂存空间不足")) || resp.Header().Get("Retry-After") == "" || resp.Header().Get("Content-Disposition") != "" {
			t.Fatalf("%v %s", resp.Header(), resp.Body)
		}
		u.checkClean()
	}
}
