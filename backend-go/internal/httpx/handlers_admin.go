package httpx

import (
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/identity"
)

func (s *Server) handleAdminOverview(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.RequireAdmin(r); err != nil {
		return err
	}

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	q := sqlcgen.New(tx)

	userCounts, err := q.GetAdminUserCounts(r.Context())
	if err != nil {
		return err
	}
	engineKinds, err := q.ListAdminEngineCountsByKind(r.Context())
	if err != nil {
		return err
	}
	teachingCounts, err := q.GetAdminTeachingCounts(r.Context())
	if err != nil {
		return err
	}
	aiRows, err := q.ListAdminAiUsageByUser(r.Context())
	if err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}

	byKind := make(map[string]int64, len(engineKinds))
	var engTotal, engShared, engPrivate int64
	for _, row := range engineKinds {
		byKind[row.Api] = row.Total
		engTotal += row.Total
		engShared += row.Shared
		engPrivate += row.PrivateCount
	}

	auxByUser := s.auxUsage.Snapshot()
	var usage AiUsageTotals
	for _, row := range aiRows {
		aux := auxByUser[row.OwnerID]
		usage.TotalTokens += row.TotalTokens + aux.TotalTokens
		usage.EstimatedCostUsd += row.EstimatedCostUsd + aux.EstimatedCostUsd
	}

	WriteJSON(w, http.StatusOK, AdminOverviewResponse{
		Users: AdminUserCounts{
			Total:    userCounts.Total,
			Admins:   userCounts.Admins,
			Teachers: userCounts.Teachers,
			Students: userCounts.Students,
			Active:   userCounts.Active,
			Disabled: userCounts.Disabled,
		},
		Engines: AdminEngineCounts{
			Total:   engTotal,
			Shared:  engShared,
			Private: engPrivate,
			ByKind:  byKind,
		},
		Teaching: AdminTeachingCounts{
			Classes:     teachingCounts.Classes,
			Papers:      teachingCounts.Papers,
			Batches:     teachingCounts.Batches,
			Assignments: teachingCounts.Assignments,
			Submissions: teachingCounts.Submissions,
			Mistakes:    teachingCounts.Mistakes,
		},
		Usage: usage,
		Brand: s.brandResolver(),
	})
	return nil
}

func (s *Server) handleAdminListUsers(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.RequireAdmin(r); err != nil {
		return err
	}

	rows, err := s.queries.ListAdminUsersWithStats(r.Context())
	if err != nil {
		return err
	}
	auxByUser := s.auxUsage.Snapshot()
	out := make([]AdminUserView, 0, len(rows))
	for _, row := range rows {
		aux := auxByUser[row.ID]
		out = append(out, AdminUserView{
			UserView: UserView{
				ID:                 row.ID,
				Username:           row.Username,
				DisplayName:        row.DisplayName,
				MustChangePassword: row.TemporaryPasswordExpiresAt != nil,
				Role:               row.Role,
				Prefs:              ParseUserPrefs(row.Prefs),
				Disabled:           row.Disabled,
				CreatedAt:          FormatTime(row.CreatedAt),
			},
			Stats: UserStats{
				Batches:          row.BatchCount,
				Submissions:      row.SubmissionCount,
				Mistakes:         row.MistakeCount,
				TotalTokens:      row.TotalTokens + aux.TotalTokens,
				EstimatedCostUsd: row.EstimatedCostUsd + aux.EstimatedCostUsd,
			},
		})
	}
	WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Server) handleAdminCreateUser(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.RequireAdmin(r); err != nil {
		return err
	}
	var body AdminCreateUserRequest
	if err := DecodeStrictJSON(w, r, DefaultJSONBodyLimit, &body); err != nil {
		return err
	}
	username, password, role, err := body.Validate()
	if err != nil {
		return err
	}
	if role == "student" && strings.EqualFold(username, body.DisplayName) {
		duplicate, err := s.queries.HasStudentDisplayName(r.Context(), body.DisplayName)
		if err != nil {
			return err
		}
		if duplicate {
			return ErrConflict("已有同名学生，请改用学号或追加数字区分")
		}
	}
	hash, err := crypto.HashPassword(password)
	if err != nil {
		return err
	}
	params := sqlcgen.CreateUserParams{
		DisplayName:  body.DisplayName,
		ID:           uuid.NewString(),
		Username:     username,
		Role:         role,
		PasswordHash: hash,
		AuthVersion:  1,
		Disabled:     false,
		Prefs:        []byte(`{"locale":"zh-CN"}`),
		CreatedAt:    s.nowFn(),
	}
	if role == "student" {
		expiry := params.CreatedAt.Add(identity.TemporaryTTL)
		params.TemporaryPasswordExpiresAt = &expiry
	}
	created, err := s.queries.CreateUser(r.Context(), params)
	if db.IsUniqueViolation(err) {
		return ErrConflict("已有账号，请改用学号或追加数字区分")
	}
	if err != nil {
		return err
	}
	WriteJSON(w, http.StatusCreated, UserViewFromModel(created))
	return nil
}

func (s *Server) handleAdminPatchUser(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.RequireAdmin(r)
	if err != nil {
		return err
	}
	targetID := chi.URLParam(r, "id")
	if !ValidateID(targetID) {
		return ErrBadRequest("数据校验失败")
	}

	var body AdminPatchUserRequest
	if err := DecodeStrictJSON(w, r, DefaultJSONBodyLimit, &body); err != nil {
		return err
	}
	if err := body.Validate(); err != nil {
		return err
	}

	if actor.ID == targetID && ((body.Disabled.Set && body.Disabled.Value) || (body.Role.Set && body.Role.Value != "admin")) {
		return ErrForbidden("没有权限")
	}

	var nextHash string
	if body.Password.Set {
		nextHash, err = crypto.HashPassword(body.Password.Value)
		if err != nil {
			return err
		}
	}

	var saved sqlcgen.User
	err = db.WithTx(r.Context(), s.pool, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		// Lock actor and target in ascending ID order to eliminate AB-BA deadlocks and
		// serialize concurrent mutual admin disablement/demotion races.
		var liveActor, live sqlcgen.User
		if actor.ID == targetID {
			u, lockErr := q.LockUserByID(r.Context(), actor.ID)
			if lockErr != nil {
				if db.IsNotFound(lockErr) {
					return ErrUnauthorized("请登录")
				}
				return lockErr
			}
			liveActor, live = u, u
		} else if actor.ID < targetID {
			a, lockErr := q.LockUserByID(r.Context(), actor.ID)
			if lockErr != nil {
				if db.IsNotFound(lockErr) {
					return ErrUnauthorized("请登录")
				}
				return lockErr
			}
			t, lockErr := q.LockUserByID(r.Context(), targetID)
			if lockErr != nil {
				return lockErr
			}
			liveActor, live = a, t
		} else {
			t, lockErr := q.LockUserByID(r.Context(), targetID)
			if lockErr != nil {
				return lockErr
			}
			a, lockErr := q.LockUserByID(r.Context(), actor.ID)
			if lockErr != nil {
				if db.IsNotFound(lockErr) {
					return ErrUnauthorized("请登录")
				}
				return lockErr
			}
			liveActor, live = a, t
		}

		if liveActor.Disabled || liveActor.AuthVersion != actor.AuthVersion {
			return ErrUnauthorized("请登录")
		}
		if liveActor.Role != "admin" {
			return ErrForbidden("没有权限")
		}

		role := live.Role
		if body.Role.Set {
			role = body.Role.Value
		}
		if live.TemporaryPasswordExpiresAt != nil && role != "student" && nextHash == "" {
			return ErrBadRequest("变更角色前须先设置正式密码")
		}
		disabled := live.Disabled
		if body.Disabled.Set {
			disabled = body.Disabled.Value
		}
		pwHash := live.PasswordHash
		if nextHash != "" {
			pwHash = nextHash
		}
		revoke := nextHash != "" || disabled != live.Disabled || role != live.Role
		authVersion := live.AuthVersion
		if revoke {
			authVersion++
		}
		updated, updErr := q.UpdateUserAdminFields(r.Context(), sqlcgen.UpdateUserAdminFieldsParams{
			ID:           live.ID,
			Role:         role,
			Disabled:     disabled,
			PasswordHash: pwHash,
			AuthVersion:  authVersion,
		})
		if updErr != nil {
			return updErr
		}
		if live.Role == "admin" && !live.Disabled && (role != "admin" || disabled) {
			activeAdmins, cntErr := q.CountActiveAdmins(r.Context())
			if cntErr != nil {
				return cntErr
			}
			if activeAdmins < 1 {
				return ErrConflict("至少需要保留一名启用中的管理员")
			}
		}
		if revoke {
			if err := q.DeleteAllSessionsByUser(r.Context(), live.ID); err != nil {
				return err
			}
			if _, err := tx.Exec(r.Context(),
				`UPDATE student_activation_tokens SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`,
				live.ID, s.nowFn(),
			); err != nil {
				return err
			}
		}
		saved = updated
		return nil
	})
	if err != nil {
		return err
	}

	WriteJSON(w, http.StatusOK, UserViewFromModel(saved))
	return nil
}

func (s *Server) handleAdminListClasses(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.RequireAdmin(r); err != nil {
		return err
	}
	rows, err := s.queries.ListAdminClasses(r.Context())
	if err != nil {
		return err
	}
	out := make([]AdminClassSummary, 0, len(rows))
	for _, row := range rows {
		out = append(out, AdminClassSummary{
			ID:              row.ID,
			Name:            row.Name,
			Code:            row.Code,
			OwnerID:         row.OwnerID,
			OwnerUsername:   row.OwnerUsername,
			StudentCount:    row.StudentCount,
			AssignmentCount: row.AssignmentCount,
			SubmittedCount:  row.SubmittedCount,
			ReturnedCount:   row.ReturnedCount,
			CreatedAt:       FormatTime(row.CreatedAt),
		})
	}
	WriteJSON(w, http.StatusOK, out)
	return nil
}

func (s *Server) handleAdminListEngines(w http.ResponseWriter, r *http.Request) error {
	if _, err := s.RequireAdmin(r); err != nil {
		return err
	}
	rows, err := s.queries.ListAdminEngines(r.Context())
	if err != nil {
		return err
	}
	out := make([]AdminEngineSummary, 0, len(rows))
	for _, row := range rows {
		out = append(out, AdminEngineSummary{
			ID:             row.ID,
			OwnerID:        row.OwnerID,
			Name:           row.Name,
			API:            row.Api,
			BaseURL:        row.BaseUrl,
			Model:          row.Model,
			Thinking:       row.Thinking,
			EmbeddingModel: row.EmbeddingModel,
			Shared:         row.Shared,
			InputCost:      row.InputCost,
			OutputCost:     row.OutputCost,
			CreatedAt:      FormatTime(row.CreatedAt),
			HasAPIKey:      true,
			OwnerUsername:  row.OwnerUsername,
		})
	}
	if err := s.enrichAdminEnginesProbeState(r.Context(), out); err != nil {
		return err
	}
	WriteJSON(w, http.StatusOK, out)
	return nil
}
