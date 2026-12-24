package mistakes

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
)

const maxTransientRetries = 5

func pgTransientCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "40P01", "40001", "55P03":
			return pgErr.Code
		}
	}
	return ""
}

func withTransientRetry[T any](ctx context.Context, fn func() (T, error)) (T, error) {
	var zero T
	for attempt := 0; attempt < maxTransientRetries; attempt++ {
		res, err := fn()
		if code := pgTransientCode(err); code != "" {
			if attempt+1 < maxTransientRetries {
				t := time.NewTimer(time.Duration(15*(attempt+1)) * time.Millisecond)
				select {
				case <-ctx.Done():
					t.Stop()
					return zero, ctx.Err()
				case <-t.C:
					continue
				}
			}
			if code == "55P03" {
				return zero, errConflict("资源锁定超时，请稍后重试")
			}
			return zero, errConflict("并发写入冲突，请稍后重试")
		}
		return res, err
	}
	return zero, errConflict("并发写入冲突，请稍后重试")
}

func parseOptNullString(raw json.RawMessage) (set bool, val *string, err error) {
	if len(raw) == 0 {
		return false, nil, nil
	}
	if strings.TrimSpace(string(raw)) == "null" {
		return true, nil, nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return false, nil, errBadRequest("数据校验失败")
	}
	if strings.ContainsRune(s, 0) {
		return false, nil, errBadRequest("不允许包含 NUL 字符")
	}
	return true, &s, nil
}

func decodeMistakeImage(b64 string, maxBytes int) ([]byte, string, string, error) {
	cleaned := strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(b64, "\n", ""), "\r", ""), " ", "")
	raw, err := base64.StdEncoding.DecodeString(cleaned)
	if err != nil || len(raw) < 12 || len(raw) > maxBytes {
		return nil, "", "", errBadRequest(fmt.Sprintf("图片大小无效，单张不能超过 %d MB", maxBytes/(1024*1024)))
	}
	m, _, ok := assets.SniffAllowedUpload(raw)
	if !ok || (m != "image/jpeg" && m != "image/png" && m != "image/webp") {
		return nil, "", "", errBadRequest("图片文件格式无效，仅支持 JPEG / PNG / WebP")
	}
	return raw, m, assets.DefaultExtForMime(m), nil
}
