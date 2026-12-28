package classroom

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/identity"
)

type bulkStudentsRequest struct {
	Students  json.RawMessage `json:"students"`
	Usernames json.RawMessage `json:"usernames"`
}

type bulkStudentItemObj struct {
	Username optString `json:"username"`
	Password optString `json:"password"`
}

func generateStudentActivationCode() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	var b strings.Builder
	b.Grow(19)
	for i := 0; i < 16; i++ {
		if i > 0 && i%4 == 0 {
			b.WriteByte('-')
		}
		b.WriteByte(activationCodeAlphabet[int(raw[i])%len(activationCodeAlphabet)])
	}
	return b.String(), nil
}

func generateUnusableSecretPassword() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

func sha256HexToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func parseBulkStudentUsernames(req bulkStudentsRequest) (validNames []string, immediateFailed []BulkImportFailure, err error) {
	hasStudents := len(bytes.TrimSpace(req.Students)) > 0
	hasUsernames := len(bytes.TrimSpace(req.Usernames)) > 0
	if hasStudents == hasUsernames {
		return nil, nil, errBadRequest("数据校验失败")
	}

	rawArr := bytes.TrimSpace(req.Students)
	if hasUsernames {
		rawArr = bytes.TrimSpace(req.Usernames)
	}
	if bytes.Equal(rawArr, []byte("null")) {
		return nil, nil, errBadRequest("数据校验失败")
	}

	var elems []json.RawMessage
	if err := json.Unmarshal(rawArr, &elems); err != nil || len(elems) < 1 || len(elems) > maxBulkStudentImportItems {
		return nil, nil, errBadRequest("数据校验失败")
	}

	seen := make(map[string]bool, len(elems))
	for _, elem := range elems {
		trimmed := bytes.TrimSpace(elem)
		var rawName string
		if len(trimmed) > 0 && trimmed[0] == '"' {
			if err := json.Unmarshal(trimmed, &rawName); err != nil {
				return nil, nil, errBadRequest("数据校验失败")
			}
		} else {
			if hasUsernames {
				return nil, nil, errBadRequest("数据校验失败")
			}
			var obj bulkStudentItemObj
			if err := decodeStrictJSONBytes(trimmed, &obj); err != nil || !obj.Username.Set {
				return nil, nil, errBadRequest("数据校验失败")
			}
			rawName = obj.Username.Value
		}

		norm, valid := identity.NormalizeUsername(rawName)
		if norm == "" {
			immediateFailed = append(immediateFailed, BulkImportFailure{Username: rawName, Reason: "用户名不能为空"})
			continue
		}
		if seen[norm] {
			if valid && !identity.CanLinkByLogin(norm, "") {
				return nil, nil, errBadRequest("重名或学号重复，" + chooseLogin)
			}
			continue
		}
		seen[norm] = true
		if !valid {
			immediateFailed = append(immediateFailed, BulkImportFailure{Username: norm, Reason: "用户名格式无效（请使用中文姓名、学号或英文用户名）"})
			continue
		}
		validNames = append(validNames, norm)
	}
	return validNames, immediateFailed, nil
}

func nonNilFailures(in []BulkImportFailure) []BulkImportFailure {
	if len(in) == 0 {
		return []BulkImportFailure{}
	}
	out := make([]BulkImportFailure, len(in))
	copy(out, in)
	return out
}
