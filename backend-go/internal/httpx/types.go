package httpx

import (
	"encoding/json"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
)

const isoTimeMillis = "2006-01-02T15:04:05.000Z"

// FormatTime formats timestamps to match JavaScript Date.prototype.toISOString().
func FormatTime(t time.Time) string {
	return t.UTC().Format(isoTimeMillis)
}

// UserPrefs matches @hongbi/schema prefs output shape with exact defaults and omitempty optionals.
type UserPrefs struct {
	Locale                  string `json:"locale"`
	ProviderID              string `json:"providerId,omitempty"`
	PaperProviderID         string `json:"paperProviderId,omitempty"`
	HelperProviderID        string `json:"helperProviderId,omitempty"`
	RecheckProviderID       string `json:"recheckProviderId,omitempty"`
	EmbeddingMode           string `json:"embeddingMode"`
	EmbeddingProviderID     string `json:"embeddingProviderId,omitempty"`
	DefaultGradePromptID    string `json:"defaultGradePromptId,omitempty"`
	DefaultExtractPromptID  string `json:"defaultExtractPromptId,omitempty"`
	DefaultHighRes          bool   `json:"defaultHighRes"`
	DefaultSolveBeforeGrade bool   `json:"defaultSolveBeforeGrade"`
	DefaultRecheckMode      string `json:"defaultRecheckMode"`
}

// DefaultUserPrefs returns UserPrefs populated with @hongbi/schema Zod defaults.
func DefaultUserPrefs() UserPrefs {
	return UserPrefs{
		Locale:                  "zh-CN",
		EmbeddingMode:           "auto",
		DefaultHighRes:          false,
		DefaultSolveBeforeGrade: false,
		DefaultRecheckMode:      "smart",
	}
}

// ParseUserPrefs decodes users.prefs JSONB and fills @hongbi/schema defaults.
func ParseUserPrefs(raw []byte) UserPrefs {
	p := DefaultUserPrefs()
	if len(raw) == 0 {
		return p
	}
	var parsed struct {
		Locale                  *string `json:"locale"`
		ProviderID              *string `json:"providerId"`
		PaperProviderID         *string `json:"paperProviderId"`
		HelperProviderID        *string `json:"helperProviderId"`
		RecheckProviderID       *string `json:"recheckProviderId"`
		EmbeddingMode           *string `json:"embeddingMode"`
		EmbeddingProviderID     *string `json:"embeddingProviderId"`
		DefaultGradePromptID    *string `json:"defaultGradePromptId"`
		DefaultExtractPromptID  *string `json:"defaultExtractPromptId"`
		DefaultHighRes          *bool   `json:"defaultHighRes"`
		DefaultSolveBeforeGrade *bool   `json:"defaultSolveBeforeGrade"`
		DefaultRecheckMode      *string `json:"defaultRecheckMode"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return p
	}
	if parsed.Locale != nil && *parsed.Locale != "" {
		p.Locale = *parsed.Locale
	}
	if parsed.ProviderID != nil {
		p.ProviderID = *parsed.ProviderID
	}
	if parsed.PaperProviderID != nil {
		p.PaperProviderID = *parsed.PaperProviderID
	}
	if parsed.HelperProviderID != nil {
		p.HelperProviderID = *parsed.HelperProviderID
	}
	if parsed.RecheckProviderID != nil {
		p.RecheckProviderID = *parsed.RecheckProviderID
	}
	if parsed.EmbeddingMode != nil && *parsed.EmbeddingMode != "" {
		p.EmbeddingMode = *parsed.EmbeddingMode
	}
	if parsed.EmbeddingProviderID != nil {
		p.EmbeddingProviderID = *parsed.EmbeddingProviderID
	}
	if parsed.DefaultGradePromptID != nil {
		p.DefaultGradePromptID = *parsed.DefaultGradePromptID
	}
	if parsed.DefaultExtractPromptID != nil {
		p.DefaultExtractPromptID = *parsed.DefaultExtractPromptID
	}
	if parsed.DefaultHighRes != nil {
		p.DefaultHighRes = *parsed.DefaultHighRes
	}
	if parsed.DefaultSolveBeforeGrade != nil {
		p.DefaultSolveBeforeGrade = *parsed.DefaultSolveBeforeGrade
	}
	if parsed.DefaultRecheckMode != nil && *parsed.DefaultRecheckMode != "" {
		p.DefaultRecheckMode = *parsed.DefaultRecheckMode
	}
	return p
}

// UserView matches @hongbi/schema user (never includes passwordHash or authVersion).
type UserView struct {
	DisplayName        string    `json:"displayName,omitempty"`
	MustChangePassword bool      `json:"mustChangePassword,omitempty"`
	ID                 string    `json:"id"`
	Username           string    `json:"username"`
	Role               string    `json:"role"`
	Prefs              UserPrefs `json:"prefs"`
	Disabled           bool      `json:"disabled"`
	CreatedAt          string    `json:"createdAt"`
}

func UserViewFromModel(u sqlcgen.User) UserView {
	return UserView{
		ID:                 u.ID,
		Username:           u.Username,
		DisplayName:        u.DisplayName,
		MustChangePassword: u.TemporaryPasswordExpiresAt != nil,
		Role:               u.Role,
		Prefs:              ParseUserPrefs(u.Prefs),
		Disabled:           u.Disabled,
		CreatedAt:          FormatTime(u.CreatedAt),
	}
}

// JoinedClassView is returned in POST /api/auth/register when a classCode was provided.
type JoinedClassView struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Code string `json:"code"`
}

// RegisterResponse matches POST /api/auth/register 201 payload.
type RegisterResponse struct {
	User        UserView         `json:"user"`
	JoinedClass *JoinedClassView `json:"joinedClass"`
}

// OKResponse matches GET /api/health and PATCH /api/me/password.
type OKResponse struct {
	OK bool `json:"ok"`
}

// AiUsageTotals matches aggregateAiUsage totals in apps/api/src/admin.ts.
type AiUsageTotals struct {
	CachedInputTokens int64   `json:"cachedInputTokens"`
	UncachedTokens    int64   `json:"uncachedTokens"`
	HasUnpriced       bool    `json:"hasUnpriced"`
	TotalTokens       int64   `json:"totalTokens"`
	EstimatedCostUsd  float64 `json:"estimatedCostUsd"`
}

type StageUsage struct {
	AiUsageTotals
	UnpricedModels []string `json:"unpricedModels,omitempty"`
}

type StudentQuotaUsage struct {
	TodayRequests int64   `json:"todayRequests"`
	TodayTokens   int64   `json:"todayTokens"`
	TodayCostUSD  float64 `json:"todayCostUsd"`
	TotalRequests int64   `json:"totalRequests"`
	TotalTokens   int64   `json:"totalTokens"`
	TotalCostUSD  float64 `json:"totalCostUsd"`
}

// UserStats matches stats object returned per user by GET /api/admin/users.
type UserStats struct {
	Quota            *StudentQuotaUsage `json:"quota,omitempty"`
	HasUnpriced      bool               `json:"hasUnpriced"`
	Batches          int64              `json:"batches"`
	Submissions      int64              `json:"submissions"`
	Mistakes         int64              `json:"mistakes"`
	TotalTokens      int64              `json:"totalTokens"`
	EstimatedCostUsd float64            `json:"estimatedCostUsd"`
}

// AdminUserView matches GET /api/admin/users array item.
type AdminUserView struct {
	UserView
	Stats UserStats `json:"stats"`
}

// AdminOverviewResponse matches @hongbi/schema adminOverview.
type AdminOverviewResponse struct {
	UsageByStage map[string]StageUsage `json:"usageByStage"`
	Users        AdminUserCounts       `json:"users"`
	Engines      AdminEngineCounts     `json:"engines"`
	Teaching     AdminTeachingCounts   `json:"teaching"`
	Usage        AiUsageTotals         `json:"usage"`
	Brand        config.BrandConfig    `json:"brand"`
}

type AdminUserCounts struct {
	Total    int64 `json:"total"`
	Admins   int64 `json:"admins"`
	Teachers int64 `json:"teachers"`
	Students int64 `json:"students"`
	Active   int64 `json:"active"`
	Disabled int64 `json:"disabled"`
}

type AdminEngineCounts struct {
	Total   int64            `json:"total"`
	Shared  int64            `json:"shared"`
	Private int64            `json:"private"`
	ByKind  map[string]int64 `json:"byKind"`
}

type AdminTeachingCounts struct {
	Classes     int64 `json:"classes"`
	Papers      int64 `json:"papers"`
	Batches     int64 `json:"batches"`
	Assignments int64 `json:"assignments"`
	Submissions int64 `json:"submissions"`
	Mistakes    int64 `json:"mistakes"`
}

// AdminClassSummary matches @hongbi/schema adminClassSummary.
type AdminClassSummary struct {
	ID              string  `json:"id"`
	Name            string  `json:"name"`
	Code            string  `json:"code"`
	OwnerID         string  `json:"ownerId"`
	OwnerUsername   *string `json:"ownerUsername"`
	StudentCount    int64   `json:"studentCount"`
	AssignmentCount int64   `json:"assignmentCount"`
	SubmittedCount  int64   `json:"submittedCount"`
	ReturnedCount   int64   `json:"returnedCount"`
	CreatedAt       string  `json:"createdAt"`
}

// AdminEngineSummary matches @hongbi/schema adminEngineSummary (never includes encryptedKey/apiKey).
type AdminEngineSummary struct {
	ID             string  `json:"id"`
	OwnerID        string  `json:"ownerId"`
	Name           string  `json:"name"`
	API            string  `json:"api"`
	BaseURL        string  `json:"baseUrl"`
	Model          string  `json:"model"`
	Thinking       string  `json:"thinking"`
	EmbeddingModel *string `json:"embeddingModel"`
	Shared         bool    `json:"shared"`
	InputCost      float64 `json:"inputCost"`
	OutputCost     float64 `json:"outputCost"`
	CreatedAt      string  `json:"createdAt"`
	HasAPIKey      bool    `json:"hasApiKey"`
	OwnerUsername  *string `json:"ownerUsername"`
	LastTestStatus *string `json:"lastTestStatus,omitempty"`
	LastTestedAt   *string `json:"lastTestedAt,omitempty"`
	VisionVerified *bool   `json:"visionVerified,omitempty"`
	VisionTestedAt *string `json:"visionTestedAt,omitempty"`
	ProbeStale     bool    `json:"probeStale"`
}
