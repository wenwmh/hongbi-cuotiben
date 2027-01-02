package grading

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/identity"
)

var (
	reKnownSubmissionExt = regexp.MustCompile(`(?i)\.(?:jpe?g|png|webp|heic|heif|pdf|tiff?|bmp)$`)
	rePureMachineDigits  = regexp.MustCompile(`^[\d\s_.\-()#]+$`)
	reMachineCodePrefix  = regexp.MustCompile(`^[a-zA-Z]{1,16}[-_.\s]*\d[\da-zA-Z\-_.\s()]*$`)
	reMachineBareWord    = regexp.MustCompile(`(?i)^(?:img|dsc|dscn|dcim|scan|scanner|image|photo|pic|doc|document|file|upload|untitled|unknown|none|null|unnamed|paper|sheet|submission)$`)
	reMachineCNLabel     = regexp.MustCompile(`^(?:未命名.*|(?:答卷|学生|扫描件|图片|照片|文档|试卷|答题卡|未识别|未知)[-_.\s]*\d*)$`)

	errNeedMoreRosterHashes = errors.New("need more precomputed roster password hashes")
)

func stripKnownFileExt(raw string) string {
	s := strings.TrimSpace(raw)
	s = reKnownSubmissionExt.ReplaceAllString(s, "")
	return strings.TrimSpace(s)
}

func isMachineSubmissionLabel(raw string) bool {
	s := stripKnownFileExt(raw)
	if s == "" || !identity.ValidDisplayName(s) {
		return true
	}
	return rePureMachineDigits.MatchString(s) ||
		reMachineCodePrefix.MatchString(s) ||
		reMachineBareWord.MatchString(s) ||
		reMachineCNLabel.MatchString(s)
}

func cleanCandidateStudentName(raw string) string {
	s := stripKnownFileExt(raw)
	if s == "" || isMachineSubmissionLabel(s) || !identity.ValidDisplayName(s) {
		return ""
	}
	return s
}

func firstValidStudentName(detected *string, label string) string {
	if detected != nil {
		if n := cleanCandidateStudentName(*detected); n != "" {
			return n
		}
	}
	return cleanCandidateStudentName(label)
}

func generateUnusablePasswordHash() (string, error) {
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return crypto.HashPassword(hex.EncodeToString(buf[:]))
}

func precomputeUnusablePasswordHashes(count int) ([]string, error) {
	if count <= 0 {
		return nil, nil
	}
	out := make([]string, count)
	ch := make(chan int, count)
	for i := 0; i < count; i++ {
		ch <- i
	}
	close(ch)

	workers := min(8, count)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var firstErr error
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for idx := range ch {
				h, err := generateUnusablePasswordHash()
				mu.Lock()
				if err != nil && firstErr == nil {
					firstErr = err
				} else if err == nil {
					out[idx] = h
				}
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return out, firstErr
}

func insertInternalClassRosterStudentTx(
	ctx context.Context,
	tx pgx.Tx,
	classID, displayName, passwordHash string,
	stamp time.Time,
) (string, error) {
	studentID := uuid.NewString()
	rosterUsername := "roster_" + uuid.NewString()
	if _, err := tx.Exec(ctx, `
		INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at, display_name)
		VALUES ($1, $2, 'student', $3, 1, false, '{}'::jsonb, $4, $5)`,
		studentID, rosterUsername, passwordHash, stamp, displayName,
	); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO memberships (id, class_id, student_id, joined_at, allow_password_reset)
		VALUES ($1, $2, $3, $4, false)`,
		uuid.NewString(), classID, studentID, stamp,
	); err != nil {
		return "", err
	}
	return studentID, nil
}

// resolveOrCreateClassRosterStudentTx looks up or creates an internal roster student in batch.ClassID.
// Caller MUST already hold locks on batches -> classes -> submissions (and question_results if syncing mistakes).
func resolveOrCreateClassRosterStudentTx(
	ctx context.Context,
	tx pgx.Tx,
	batch sqlcgen.Batch,
	excludeSubID, displayName, preHashedPw string,
	stamp time.Time,
) (string, error) {
	rows, err := tx.Query(ctx, `
		SELECT u.id
		FROM memberships m
		JOIN users u ON u.id = m.student_id
		WHERE m.class_id = $1 AND u.role = 'student' AND NOT u.disabled
		  AND COALESCE(NULLIF(BTRIM(u.display_name), ''), u.username) = $2
		ORDER BY u.id COLLATE "C" ASC`,
		*batch.ClassID, displayName,
	)
	if err != nil {
		return "", err
	}
	var matches []string
	for rows.Next() {
		var uid string
		if err := rows.Scan(&uid); err != nil {
			rows.Close()
			return "", err
		}
		matches = append(matches, uid)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return "", err
	}
	if len(matches) > 1 {
		return "", errConflict("本班存在多名同名学生，请从花名册中选择具体学生")
	}
	if len(matches) == 1 {
		var dup bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS (
				SELECT 1 FROM submissions s
				WHERE s.batch_id = $1 AND s.student_id = $2 AND s.id <> $3
				  AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = $1)
			)`, batch.ID, matches[0], excludeSubID,
		).Scan(&dup); err != nil {
			return "", err
		}
		if dup {
			return "", errConflict("该学生在本批次已关联另一份答卷")
		}
		return matches[0], nil
	}
	return insertInternalClassRosterStudentTx(ctx, tx, *batch.ClassID, displayName, preHashedPw, stamp)
}

func listActiveClassRosterByNameTx(ctx context.Context, tx pgx.Tx, classID string) (map[string][]string, error) {
	rows, err := tx.Query(ctx, `
		SELECT u.id, COALESCE(NULLIF(BTRIM(u.display_name), ''), u.username)
		FROM memberships m
		JOIN users u ON u.id = m.student_id
		WHERE m.class_id = $1 AND u.role = 'student' AND NOT u.disabled
		ORDER BY u.id COLLATE "C" ASC`, classID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string][]string)
	for rows.Next() {
		var uid, name string
		if err := rows.Scan(&uid, &name); err != nil {
			return nil, err
		}
		out[name] = append(out[name], uid)
	}
	return out, rows.Err()
}
