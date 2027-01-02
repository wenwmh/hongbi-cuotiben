package httpx_test

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"gopkg.in/yaml.v3"
)

type openAPIDoc struct {
	OpenAPI    string                          `yaml:"openapi"`
	Info       map[string]any                  `yaml:"info"`
	Paths      map[string]map[string]yaml.Node `yaml:"paths"`
	Components struct {
		SecuritySchemes map[string]any           `yaml:"securitySchemes"`
		Schemas         map[string]openAPISchema `yaml:"schemas"`
	} `yaml:"components"`
}

type openAPIParam struct {
	Name     string `yaml:"name"`
	In       string `yaml:"in"`
	Required bool   `yaml:"required"`
}

type openAPISchema struct {
	Type       string         `yaml:"type"`
	Ref        string         `yaml:"$ref"`
	Items      *openAPISchema `yaml:"items"`
	Required   []string       `yaml:"required"`
	Properties map[string]any `yaml:"properties"`
}

type openAPIMedia struct {
	Schema openAPISchema `yaml:"schema"`
}

type openAPIResp struct {
	Description string                  `yaml:"description"`
	Content     map[string]openAPIMedia `yaml:"content"`
}

type openAPIReqBody struct {
	Required bool                    `yaml:"required"`
	Content  map[string]openAPIMedia `yaml:"content"`
}

type openAPIOp struct {
	Summary     string                 `yaml:"summary"`
	Tags        []string               `yaml:"tags"`
	OperationID string                 `yaml:"operationId"`
	XRoles      []string               `yaml:"x-roles"`
	Parameters  []openAPIParam         `yaml:"parameters"`
	RequestBody *openAPIReqBody        `yaml:"requestBody"`
	Responses   map[string]openAPIResp `yaml:"responses"`
}

var validOpenAPIMethods = map[string]bool{
	"get": true, "post": true, "put": true, "patch": true,
	"delete": true, "head": true, "options": true, "trace": true,
}

func normalizeChiPathForOpenAPI(route string) string {
	if route == "/api/assets/*" {
		return "/api/assets/{key}"
	}
	return route
}

// newOfflineLazyPool creates a pgxpool.Pool with MinConns=0 that never dials PostgreSQL,
// allowing httpx.NewServer to mount all routes and verify OpenAPI parity completely offline.
func newOfflineLazyPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig("postgres://offline:offline@127.0.0.1:1/offline?sslmode=disable")
	if err != nil {
		t.Fatalf("pgxpool.ParseConfig: %v", err)
	}
	cfg.MinConns = 0
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatalf("pgxpool.NewWithConfig: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// @regression HB-REG-REAL-E2E-20261229
func TestOpenAPI31ContractBidirectionalParity(t *testing.T) {
	pool := newOfflineLazyPool(t)
	dir := t.TempDir()
	store, err := storage.NewLocalFS(dir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: "http://127.0.0.1:8010"})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}
	defer pyClient.Close()

	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: &config.Config{
			PublicOrigin:    testOrigin,
			CookieSecure:    true,
			Brand:           config.DefaultBrandConfig,
			StorageDriver:   "local",
			LocalStorageDir: dir,
			WorkDir:         dir,
			PyToolsURL:      "http://127.0.0.1:8010",
			Port:            8083,
		},
		Pool:    pool,
		Box:     box,
		Storage: store,
		PyTools: pyClient,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer httpx.CloseM2CHubs(srv)
	defer httpx.CloseM3BHubs(srv)

	mounted := make(map[string]bool)
	if err := chi.Walk(srv.Router(), func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		key := strings.ToUpper(method) + " " + normalizeChiPathForOpenAPI(route)
		if mounted[key] {
			t.Fatalf("duplicate chi route: %s", key)
		}
		mounted[key] = true
		return nil
	}); err != nil {
		t.Fatalf("chi.Walk: %v", err)
	}

	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	specPath := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "api", "openapi.yaml"))
	raw, err := os.ReadFile(specPath)
	if err != nil {
		t.Fatalf("read %s: %v", specPath, err)
	}

	if regexp.MustCompile(`(?m)^\s*no\s*:`).Match(raw) {
		t.Fatal("quote no property keys for YAML 1.1 consumers")
	}

	var doc openAPIDoc
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse openapi.yaml: %v", err)
	}
	if doc.OpenAPI != "3.1.0" {
		t.Fatalf("expected openapi version 3.1.0, got %q", doc.OpenAPI)
	}
	if _, ok := doc.Components.SecuritySchemes["sessionCookie"]; !ok {
		t.Fatal("openapi.yaml missing components.securitySchemes.sessionCookie")
	}
	if len(doc.Components.Schemas) < 30 {
		t.Fatalf("openapi.yaml components.schemas too sparse (got %d, want >= 30 domain schemas)", len(doc.Components.Schemas))
	}
	for sName, sc := range doc.Components.Schemas {
		if sc.Type == "object" && len(sc.Properties) == 0 {
			t.Errorf("components.schemas.%s must not be an empty stub object", sName)
		}
	}
	recheck, _ := doc.Components.Schemas["QuestionResultView"].Properties["recheckStatus"].(map[string]any)
	statuses, _ := recheck["enum"].([]any)
	for _, status := range []string{"not_requested", "skipped", "failed", "agreed", "disagreed", "kept_primary", "adopted_recheck"} {
		if !slices.Contains(statuses, any(status)) {
			t.Errorf("QuestionResultView.recheckStatus missing %q", status)
		}
	}

	rePathParam := regexp.MustCompile(`\{([^/}]+)\}`)
	documented := make(map[string]bool)
	opsByKey := make(map[string]openAPIOp)
	opIDs := make(map[string]string)

	for path, methods := range doc.Paths {
		if !strings.HasPrefix(path, "/api/") {
			t.Errorf("openapi path %q must start with /api/", path)
		}
		if strings.Contains(path, "*") {
			t.Errorf("openapi path %q must use OpenAPI template param instead of wildcard *", path)
		}

		// Verify path-level parameters match {param} placeholders 1:1.
		wantParams := make(map[string]bool)
		for _, m := range rePathParam.FindAllStringSubmatch(path, -1) {
			wantParams[m[1]] = true
		}
		gotPathParams := make(map[string]bool)
		if pNode, has := methods["parameters"]; has {
			var pList []openAPIParam
			if err := pNode.Decode(&pList); err != nil {
				t.Errorf("decode path parameters on %s: %v", path, err)
			}
			for _, p := range pList {
				if p.In == "path" {
					if !p.Required {
						t.Errorf("path param %q on %s must be required: true", p.Name, path)
					}
					gotPathParams[p.Name] = true
				}
			}
		}
		for wp := range wantParams {
			if !gotPathParams[wp] {
				t.Errorf("path %s missing declared path parameter %q", path, wp)
			}
		}
		for gp := range gotPathParams {
			if !wantParams[gp] {
				t.Errorf("path %s declares extraneous path parameter %q not present in template", path, gp)
			}
		}

		for meth, node := range methods {
			lower := strings.ToLower(meth)
			if lower == "parameters" || lower == "summary" || lower == "description" || lower == "servers" {
				continue
			}
			if !validOpenAPIMethods[lower] {
				t.Errorf("openapi path %q has invalid HTTP method key %q", path, meth)
				continue
			}
			var op openAPIOp
			if err := node.Decode(&op); err != nil {
				t.Errorf("decode openapi operation %s %s: %v", strings.ToUpper(lower), path, err)
				continue
			}
			key := strings.ToUpper(lower) + " " + path
			if documented[key] {
				t.Errorf("duplicate openapi operation: %s", key)
			}
			documented[key] = true
			opsByKey[key] = op

			if strings.TrimSpace(op.OperationID) == "" {
				t.Errorf("openapi operation %s missing operationId", key)
			} else if prev, dup := opIDs[op.OperationID]; dup {
				t.Errorf("duplicate operationId %q used by %s and %s", op.OperationID, prev, key)
			} else {
				opIDs[op.OperationID] = key
			}
			if strings.TrimSpace(op.Summary) == "" {
				t.Errorf("openapi operation %s missing summary", key)
			}
			if len(op.Tags) == 0 {
				t.Errorf("openapi operation %s missing tags", key)
			}
			if len(op.XRoles) == 0 {
				t.Errorf("openapi operation %s missing x-roles security metadata", key)
			}
			if len(op.Responses) == 0 {
				t.Errorf("openapi operation %s missing responses", key)
			}
		}
	}

	// Verify 0 undocumented and 0 phantom routes.
	var undocumented, phantom []string
	for k := range mounted {
		if !documented[k] {
			undocumented = append(undocumented, k)
		}
	}
	for k := range documented {
		if !mounted[k] {
			phantom = append(phantom, k)
		}
	}
	sort.Strings(undocumented)
	sort.Strings(phantom)
	if len(undocumented) > 0 || len(phantom) > 0 {
		t.Fatalf("OpenAPI 3.1 contract drift!\nundocumented (%d):\n%s\nphantom (%d):\n%s",
			len(undocumented), strings.Join(undocumented, "\n"),
			len(phantom), strings.Join(phantom, "\n"))
	}

	// Verify all 24 JSON-array endpoints explicitly declare type: array with items (never stub type: object).
	arrayRoutes := []string{
		"GET /api/admin/users", "GET /api/admin/classes", "GET /api/admin/engines",
		"GET /api/providers", "GET /api/prompt-templates", "GET /api/classes",
		"GET /api/classes/{id}/students", "GET /api/papers", "GET /api/papers/summary",
		"POST /api/paper-questions/{qid}/split", "POST /api/papers/{id}/questions/{qid}/split",
		"POST /api/papers/{id}/questions/sort", "POST /api/questions/search",
		"GET /api/topics", "GET /api/mistakes", "POST /api/mistakes/search",
		"GET /api/batches", "GET /api/batches/summary", "GET /api/batches/{id}/stats",
		"POST /api/results/{resultId}/split", "GET /api/assignments",
		"GET /api/student/classes", "GET /api/student/assignments", "GET /api/student/mistakes",
	}
	for _, key := range arrayRoutes {
		op := opsByKey[key]
		resp, ok := op.Responses["200"]
		if !ok {
			t.Errorf("%s missing 200 response", key)
			continue
		}
		sc := resp.Content["application/json"].Schema
		if sc.Type != "array" || sc.Items == nil || sc.Items.Ref == "" {
			t.Errorf("%s must declare JSON array response with $ref items, got %+v", key, sc)
		}
	}

	// Verify critical 201 Created codes, required requestBodies (e.g. undo), and query params.
	for _, key := range []string{
		"POST /api/assets/upload", "POST /api/batches/{id}/submissions",
		"POST /api/batches/{id}/promote-paper", "POST /api/submissions/{id}/results",
		"POST /api/prompt-templates/{id}/clone", "POST /api/student/mistakes/{id}/corrections",
		"POST /api/papers/{id}/questions",
	} {
		if _, ok := opsByKey[key].Responses["201"]; !ok {
			t.Errorf("%s must declare 201 Created response", key)
		}
	}
	if undo := opsByKey["POST /api/results/{resultId}/undo"]; undo.RequestBody == nil || !undo.RequestBody.Required {
		t.Errorf("POST /api/results/{resultId}/undo must declare required requestBody")
	}
	for _, qKey := range []string{"GET /api/papers/{id}/export", "GET /api/questions", "DELETE /api/questions/{id}", "GET /api/mistakes", "GET /api/student/mistakes"} {
		if !slices.ContainsFunc(opsByKey[qKey].Parameters, func(p openAPIParam) bool { return p.In == "query" }) {
			t.Errorf("%s must declare query parameters", qKey)
		}
	}
	subOp := opsByKey["POST /api/student/assignments/{id}/submit"]
	for _, code := range []string{"200", "201"} {
		if r, ok := subOp.Responses[code]; !ok || r.Content["application/json"].Schema.Ref != "#/components/schemas/StudentSubmitResponse" {
			t.Errorf("POST /api/student/assignments/{id}/submit %s must $ref StudentSubmitResponse, got %+v", code, r)
		}
	}
	for _, name := range []string{"PaperQuestionView", "PoolQuestionView"} {
		for _, field := range []string{"occurrences", "matchMeta"} {
			if _, ok := doc.Components.Schemas[name].Properties[field]; !ok {
				t.Errorf("missing %s.%s", name, field)
			}
		}
	}
	wantSchemaProps := map[string][]string{
		"CorrectionCheckRequest":                {"correctionIndex", "answer", "note", "imageData", "imageMime", "saveCorrection"},
		"MistakeCheckResponse":                  {"review", "mistake"},
		"SyncPricingRequest":                    {"onlyZeroCost"},
		"RunBatchRequest":                       {"force", "allowDuplicates"},
		"GradeAssignmentRequest":                {"studentIds", "allowDuplicates"},
		"SearchRequest":                         {"target", "q", "mode", "offset", "limit", "paperId", "kind", "subject", "topicId", "poolStatus"},
		"SearchMatchMeta":                       {"score", "tier", "label", "channels", "matchedTerms", "reason"},
		"SearchRequestV2":                       {"scope", "intent", "input", "q", "paperId", "classId", "exclude", "excludePaperId", "offset", "limit"},
		"SearchPage":                            {"scope", "queryId", "items", "total", "hasMore", "degraded", "reason"},
		"SearchHit":                             {"id", "stemLatex", "occurrences", "channels", "evidence"},
		"GenerationCoverage":                    {"ownerId", "corpus", "role", "generationId", "space", "ready", "total", "failed", "missing", "reason"},
		"GenerationCommand":                     {"action", "ownerId", "corpus", "generationId", "profile"},
		"ReplaceQuestion":                       {"expectedQuestionId", "questionId", "undoToken"},
		"ReplaceResult":                         {"previousQuestionId", "questionId", "undoToken"},
		"ProviderView":                          {"id", "ownerId", "name", "api", "baseUrl", "model", "thinking", "embeddingModel", "shared", "inputCost", "outputCost", "createdAt", "hasApiKey", "lastTestStatus", "lastTestedAt", "visionVerified", "visionTestedAt", "probeStale"},
		"AdminEngineView":                       {"id", "ownerId", "name", "api", "baseUrl", "model", "thinking", "embeddingModel", "shared", "inputCost", "outputCost", "createdAt", "hasApiKey", "ownerUsername", "lastTestStatus", "lastTestedAt", "visionVerified", "visionTestedAt", "probeStale"},
		"ProviderTestResult":                    {"ok", "textOk", "visionOk", "visionError", "testedAt", "probeStale"},
		"AssignmentSummaryView":                 {"id", "ownerId", "classId", "batchId", "title", "description", "attachments", "dueAt", "allowLate", "allowResubmit", "status", "createdAt", "updatedAt", "className", "paperId", "showAnswers", "counts", "hasQuestionSnapshot", "questionSnapshotCount"},
		"AssignmentDetailView":                  {"id", "ownerId", "classId", "batchId", "title", "description", "attachments", "dueAt", "allowLate", "allowResubmit", "status", "createdAt", "updatedAt", "className", "showAnswers", "batch", "counts", "roster", "hasQuestionSnapshot", "questionSnapshotCount"},
		"AssignmentRosterRow":                   {"studentId", "username", "displayName", "state", "revision", "fileCount", "note", "isLate", "submittedAt", "returnedAt", "teacherNote", "submissionId", "submissionStatus", "totalScore", "maxScore", "needsReviewCount", "submissionError"},
		"StudentAssignmentSummaryView":          {"id", "classId", "className", "title", "description", "dueAt", "allowLate", "allowResubmit", "status", "attachmentCount", "createdAt", "state", "isLate", "revision", "fileCount", "submittedAt", "totalScore", "maxScore", "returnedAt", "teacherNote"},
		"StudentAssignmentDetailView":           {"id", "classId", "className", "title", "description", "dueAt", "allowLate", "allowResubmit", "status", "createdAt", "updatedAt", "attachments", "state", "isLate", "canSubmit", "submission", "feedback", "questionSnapshot"},
		"StudentAssignmentQuestionSnapshot":     {"index", "orderIndex", "no", "stemLatex", "optionsJson", "structuredOptions", "optionLayout", "figureKind", "figureSvg", "figureImageUrl", "parts"},
		"StudentAssignmentQuestionPartSnapshot": {"id", "no", "stemLatex", "optionsJson", "structuredOptions", "optionLayout", "figureKind", "figureSvg", "figureImageUrl"},
		"StudentSnapshotOption":                 {"key", "label", "text", "figureSvg", "figureImageUrl"},
		"StudentSubmitResponse":                 {"id", "assignmentId", "revision", "state", "note", "isLate", "allowLate", "submittedAt", "files"},
		"BatchQuestionStat":                     {"fullScoreRate", "affectedStudents", "applicableCount", "questionNo", "paperQuestionId", "count", "wrongCount", "averageScore", "maxScore", "errorRate", "errorTagCounts", "overriddenCount", "overriddenTargetCount", "calibratableCount", "stemLatex", "referenceAnswerLatex", "figureSvg", "stepStats", "samples"},
		"PoolQuestionCreateRequest":             {"primaryTopic", "secondaryTopics", "tags", "difficulty", "assessmentSource", "vectorReviewed", "poolStatus", "subject", "kind", "defaultMaxScore", "stemLatex", "optionsJson", "structuredOptions", "optionLayout", "optionFigureImages", "parts", "answerLatex", "analysisLatex", "answerSource", "figureKind", "diagramSpec", "figureSvg", "figureTikz", "figureCaption", "figureMode", "knowledgePoints", "rubric", "variantOfId", "inlineFigure", "deduplicate"},
		"ImportDocxRequest":                     {"title", "subject", "docx", "answerDocx", "useAi", "promptTemplateId"},
		"PaperQuestionView":                     {"matchMeta", "occurrences"},
	}
	for name, dto := range map[string]any{
		"AdminOverview": httpx.AdminOverviewResponse{}, "AdminClassSummary": httpx.AdminClassSummary{},
		"AiUsageTotals": httpx.AiUsageTotals{}, "StudentQuotaUsage": httpx.StudentQuotaUsage{},
		"SubmissionView": grading.SubmissionView{}, "CornerDetectResponse": pytools.DetectCornersResponse{},
		"SyncPricingResponse": providers.SyncEnginesPricingResponse{}, "ModelCatalogSyncResponse": providers.ModelCatalogSyncSummary{},
		"WorksheetExportRequest": exports.WorksheetRequest{}, "StudentMistakeExportRequest": exports.StudentMistakeExportRequest{},
		"PaperQuestionView": papers.PaperQuestionView{},
	} {
		for _, field := range reflect.VisibleFields(reflect.TypeOf(dto)) {
			key, _, _ := strings.Cut(field.Tag.Get("json"), ",")
			if key != "" && key != "-" {
				wantSchemaProps[name] = append(wantSchemaProps[name], key)
			}
		}
	}
	for scName, wantKeys := range wantSchemaProps {
		sc, ok := doc.Components.Schemas[scName]
		if !ok {
			t.Errorf("missing components.schemas.%s", scName)
			continue
		}
		if len(sc.Properties) != len(wantKeys) {
			t.Errorf("schema %s property count = %d, want %d (%v)", scName, len(sc.Properties), len(wantKeys), sc.Properties)
		}
		for _, k := range wantKeys {
			if _, has := sc.Properties[k]; !has {
				t.Errorf("schema %s missing property %q", scName, k)
			}
		}
	}
	if slices.Contains(doc.Components.Schemas["ImportDocxRequest"].Required, "title") {
		t.Errorf("ImportDocxRequest.required must not include title")
	}
	if sm, _ := doc.Components.Schemas["BatchQuestionStat"].Properties["samples"].(map[string]any); sm != nil {
		it, _ := sm["items"].(map[string]any)
		props, _ := it["properties"].(map[string]any)
		for _, k := range []string{"resultId", "submissionId", "status", "settled", "verdict", "score", "maxScore"} {
			if _, ok := props[k]; !ok {
				t.Errorf("BatchQuestionStat.samples.items missing property %q", k)
			}
		}
	} else {
		t.Errorf("BatchQuestionStat.samples missing object schema")
	}
	for route, wantQ := range map[string][]string{
		"GET /api/student/mistakes":        {"includeUndated", "favorite", "corrected"},
		"GET /api/student/mistakes/export": {"includeUndated", "includeAnswers", "includeAnalysis", "includeStudentWrong", "favorite", "corrected", "mistakeIds"},
	} {
		for _, name := range wantQ {
			if !slices.ContainsFunc(opsByKey[route].Parameters, func(p openAPIParam) bool { return p.In == "query" && p.Name == name }) {
				t.Errorf("%s missing query parameter %q", route, name)
			}
		}
	}
}
