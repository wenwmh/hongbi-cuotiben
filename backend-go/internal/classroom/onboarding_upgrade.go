package classroom

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

func listClassInternalRosterByName(ctx context.Context, q *sqlcgen.Queries, cid string) (map[string][]string, error) {
	members, err := q.ListClassStudentUsers(ctx, cid)
	if err != nil {
		return nil, err
	}
	out := make(map[string][]string)
	for _, u := range members {
		if u.Role == "student" && !u.Disabled && strings.HasPrefix(u.Username, "roster_") && u.DisplayName != "" {
			out[u.DisplayName] = append(out[u.DisplayName], u.ID)
		}
	}
	return out, nil
}

func lockUpgradableRosterStudentsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	cid string,
	students []onboardStudent,
	pending []int,
) (map[int]string, error) {
	internalByName, err := listClassInternalRosterByName(ctx, q, cid)
	if err != nil {
		return nil, err
	}
	batchNames := make(map[string]int, len(students))
	for _, st := range students {
		if st.DisplayName != "" {
			batchNames[st.DisplayName]++
		}
	}
	type pair struct {
		idx int
		uid string
	}
	var pairs []pair
	for _, i := range pending {
		name := students[i].DisplayName
		if ids := internalByName[name]; len(ids) == 1 && batchNames[name] == 1 {
			pairs = append(pairs, pair{idx: i, uid: ids[0]})
		}
	}
	sort.Slice(pairs, func(i, j int) bool { return pairs[i].uid < pairs[j].uid })
	out := make(map[int]string, len(pairs))
	for _, p := range pairs {
		u, err := q.LockUserByID(ctx, p.uid)
		if err != nil {
			if db.IsNotFound(err) {
				continue
			}
			return nil, err
		}
		if u.Role == "student" && !u.Disabled && strings.HasPrefix(u.Username, "roster_") {
			out[p.idx] = u.ID
		}
	}
	for _, p := range pairs {
		if out[p.idx] != "" {
			if _, err := q.LockResetMembership(ctx, sqlcgen.LockResetMembershipParams{
				ClassID: cid, StudentID: p.uid,
			}); err != nil && !db.IsNotFound(err) {
				return nil, err
			}
		}
	}
	return out, nil
}

func upgradeRosterStudentInPlaceTx(
	ctx context.Context,
	tx pgx.Tx,
	cid, userID, login, passwordHash string,
	expiry *time.Time,
) (bool, error) {
	if _, err := tx.Exec(ctx, "SAVEPOINT sp_upgrade_roster_user"); err != nil {
		return false, err
	}
	tag, err := tx.Exec(ctx, `
		UPDATE users
		SET username = $2, password_hash = $3, temporary_password_expires_at = $4
		WHERE id = $1 AND role = 'student' AND username LIKE 'roster_%'`,
		userID, login, passwordHash, expiry,
	)
	if err != nil {
		_, _ = tx.Exec(ctx, "ROLLBACK TO SAVEPOINT sp_upgrade_roster_user")
		if db.IsUniqueViolation(err) {
			return false, nil
		}
		return false, err
	}
	if tag.RowsAffected() == 0 {
		_, _ = tx.Exec(ctx, "ROLLBACK TO SAVEPOINT sp_upgrade_roster_user")
		return false, nil
	}
	_, _ = tx.Exec(ctx, "RELEASE SAVEPOINT sp_upgrade_roster_user")
	if _, err := tx.Exec(ctx, `UPDATE memberships SET allow_password_reset = true WHERE class_id = $1 AND student_id = $2`, cid, userID); err != nil {
		return false, err
	}
	return true, nil
}
