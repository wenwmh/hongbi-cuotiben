package classroom_test

import (
	"bytes"
	"syscall"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

// Below 256 MiB admission fails. Between 256 and 260 MiB the spool opens
// but the first write cannot reserve its 4 MiB chunk.
func TestArchiveSmallVolume_PG16(t *testing.T) {
	dir := t.TempDir()
	var stat syscall.Statfs_t
	if err := syscall.Statfs(dir, &stat); err != nil {
		t.Fatal(err)
	}
	if stat.Bavail*uint64(stat.Bsize) >= 260<<20 {
		t.Skip("requires a small tmpfs")
	}
	u := newUXClass(t)
	svc := httpx.ClassroomService(u.srv)
	svc.SetArchiveWorkDirForTest(dir)
	u.report("测验", "student_one", "returned", true, false, 0)
	for range 4 {
		resp := u.get(u.archivePath(), u.student, 503)
		if !bytes.Contains(resp.Body.Bytes(), []byte("暂存空间不足")) || resp.Header().Get("Retry-After") == "" || resp.Header().Get("Content-Disposition") != "" {
			t.Fatalf("%v %s", resp.Header(), resp.Body)
		}
		checkSpoolClean(t, dir)
	}
	svc.SetArchiveWorkDirForTest(u.storeDir)
	u.checkStartQuota(u.student)
	u.checkClean()
}
