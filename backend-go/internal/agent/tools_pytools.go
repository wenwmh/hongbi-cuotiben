package agent

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

const maxToolCropBytes = 8 * 1024 * 1024

// PyToolsBridgeConfig binds runtime page storage keys and py-tools client for agent tools.
type PyToolsBridgeConfig struct {
	PyTools        *pytools.Client
	WorkDir        string
	PageSourceKeys map[int]string
	Logger         *slog.Logger
	WitnessSession *MathWitnessSession
	TenantID       string
	JobID          string
}

// BuildPyToolsSet returns the standard tool definitions and executor backed by py-tools
// (preferring UDS /v2/image/crop-slice zero-copy for crop_and_zoom, plus /math/* endpoints).
func BuildPyToolsSet(cfg PyToolsBridgeConfig) ([]ToolDef, ToolExecutor) {
	defs := []ToolDef{
		{
			Name:        "crop_and_zoom",
			Description: "裁剪并高清放大原卷指定页的局部区域（0-1000 归一化坐标 [x1,y1,x2,y2]），仅在局部字迹或符号模糊时调用。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"page":  map[string]any{"type": "integer", "minimum": 1, "maximum": 200},
					"scale": map[string]any{"type": "number", "minimum": pytools.MinZoom, "maximum": pytools.MaxZoom, "default": pytools.DefaultZoom},
					"bbox": map[string]any{
						"type":     "array",
						"items":    map[string]any{"type": "number", "minimum": 0, "maximum": 1000},
						"minItems": 4,
						"maxItems": 4,
					},
				},
				"required": []string{"page", "bbox"},
			},
		},
		{
			Name:        "verify_math",
			Description: "使用 SymPy 验证两个 LaTeX 数学表达式是否代数等价（涉及 CE、DG 等多字母几何线段名时请在 variables 中显式列出）。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"student_latex":   map[string]any{"type": "string"},
					"reference_latex": map[string]any{"type": "string"},
					"domain":          map[string]any{"type": "string", "enum": []string{"real", "complex"}},
					"variables": map[string]any{
						"type":  "array",
						"items": map[string]any{"type": "string"},
					},
				},
				"required": []string{"student_latex", "reference_latex"},
			},
		},
		{
			Name:        "verify_step_chain",
			Description: "使用 SymPy 逐相邻步骤验算代数化简或连等变形链（多字母变量请在 variables 中显式声明），定位首个出错步骤。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"steps": map[string]any{
						"type":  "array",
						"items": map[string]any{"type": "string"},
					},
					"variables": map[string]any{
						"type":  "array",
						"items": map[string]any{"type": "string"},
					},
				},
				"required": []string{"steps"},
			},
		},
		{
			Name:        "run_python_math",
			Description: "在受限 SymPy 沙箱中执行纯数学表达式求值或方程求解。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"script": map[string]any{"type": "string"},
				},
				"required": []string{"script"},
			},
		},
		{
			Name:        "verify_geometry_numeric",
			Description: "在隔离几何沙箱中对平面几何或含参问题建立二维解析坐标模型（无需写 import；全局已预置 math, sin/cos/tan/asin/acos/atan2/sqrt/radians/degrees/pi 及 pt, dist, circle_pt, midpoint, foot_of_perp, rotate, angle_deg, line_intersect, line_circle_intersect, circle_circle_intersect, check_on_circle, check_perp, check_parallel, check_congruent_tri, check_similar_tri, check_eq），在至少 3 组互异自由参数样本上校验题设几何不变量、实测证伪候选标答公式或检验学生非标辅助线引理。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"question_no": map[string]any{
						"type":        "string",
						"description": "当前正在验证的题号或小问号（如 \"18\" 或 \"23(1)\"），用于按题号隔离验证回执与命题记录，避免跨题串味",
					},
					"construction_code": map[string]any{
						"type":        "string",
						"description": "定义 def build(t): 返回点与几何量字典（如 {'O': pt(0,0), 'A': pt(0,1), ...}），t 为自由角度或参数",
					},
					"sample_params": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "number"},
						"minItems":    3,
						"maxItems":    8,
						"description": "至少 3 个互不退化且非特殊对称巧合的参数值（如 [35, 55, 72]）",
					},
					"invariants": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"minItems":    1,
						"description": "题设几何约束布尔表达式列表（如 check_perp(A,B,C,D)、check_on_circle(G,O,1)）",
					},
					"queries": map[string]any{
						"type": "array",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"name":           map[string]any{"type": "string"},
								"param_defs":     map[string]any{"type": "object"},
								"measured_expr":  map[string]any{"type": "string", "description": "从几何点坐标直接量测的目标值，如 dist(C,E)/dist(D,G) 或 angle_deg(A,G,C)"},
								"candidate_expr": map[string]any{"type": "string", "description": "仅用 param_defs 中参数表达的待核验答案公式，如 k 或 70"},
							},
							"required": []string{"name", "measured_expr", "candidate_expr"},
						},
					},
					"propositions": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": "待实测真伪的几何命题或学生另解引理（如 check_similar_tri(A,G,D, C,E,D)）",
					},
				},
				"required": []string{"question_no", "construction_code", "sample_params", "invariants"},
			},
		},
	}

	exec := func(ctx context.Context, name string, rawArgs json.RawMessage) (ToolOutput, error) {
		if cfg.PyTools == nil {
			return ToolOutput{}, errors.New("py-tools sidecar 未配置")
		}
		switch name {
		case "crop_and_zoom":
			return execCropAndZoom(ctx, cfg, rawArgs)
		case "verify_math":
			return execPyMathTool(ctx, cfg.PyTools, "/math/verify", rawArgs)
		case "verify_step_chain":
			return execPyMathTool(ctx, cfg.PyTools, "/math/step-chain", rawArgs)
		case "run_python_math":
			return execPyMathTool(ctx, cfg.PyTools, "/math/script", rawArgs)
		case "verify_geometry_numeric":
			return execVerifyGeometryNumeric(ctx, cfg, rawArgs)
		default:
			return ToolOutput{}, fmt.Errorf("未知工具: %s", name)
		}
	}
	return defs, exec
}

func execCropAndZoom(ctx context.Context, cfg PyToolsBridgeConfig, rawArgs json.RawMessage) (ToolOutput, error) {
	var args struct {
		Page  int        `json:"page"`
		Scale *float64   `json:"scale"`
		BBox  [4]float64 `json:"bbox"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return ToolOutput{}, fmt.Errorf("crop_and_zoom 参数无效: %w", err)
	}
	if args.Page < 1 || args.BBox[2] <= args.BBox[0]+5 || args.BBox[3] <= args.BBox[1]+5 {
		return ToolOutput{}, errors.New("crop_and_zoom 页码或坐标范围无效")
	}
	srcKey, ok := cfg.PageSourceKeys[args.Page]
	if !ok || srcKey == "" {
		return ToolOutput{}, fmt.Errorf("未找到第 %d 页的高清原图", args.Page)
	}
	if cfg.WorkDir == "" {
		return ToolOutput{}, errors.New("未配置零拷贝工作目录")
	}

	outRel := filepath.ToSlash(filepath.Join("tool-crops", uuid.NewString()+".jpg"))
	defer assets.RemoveWorkPath(cfg.WorkDir, outRel, false, cfg.Logger)

	scale := pytools.DefaultZoom
	if args.Scale != nil {
		scale = min(pytools.MaxZoom, max(pytools.MinZoom, *args.Scale))
	}
	bbox := args.BBox
	resp, err := cfg.PyTools.ImageCropSlice(ctx, pytools.CropSliceRequest{
		Operation:    pytools.CropAndZoom,
		SourceKey:    srcKey,
		SourceRoot:   "data",
		OutputRelKey: outRel,
		BBox:         &bbox,
		Scale:        &scale,
		OutputFormat: "jpeg",
	})
	if err != nil {
		return ToolOutput{}, err
	}
	data, err := assets.ReadWorkFileLimited(cfg.WorkDir, outRel, resp.OutputRelPath, true, maxToolCropBytes)
	if err != nil {
		return ToolOutput{}, err
	}
	cfgImage, format, decodeErr := image.DecodeConfig(bytes.NewReader(data))
	if decodeErr != nil || format != "jpeg" || resp.Mime != "image/jpeg" ||
		resp.Width != cfgImage.Width || resp.Height != cfgImage.Height || resp.Bytes != int64(len(data)) ||
		resp.ScaleApplied != scale || max(resp.Width, resp.Height) > 2400 {
		return ToolOutput{}, errors.New("放大切片尺寸或格式与回执不符")
	}
	return ToolOutput{
		Text:      fmt.Sprintf("已返回第 %d 页局部高清放大切片（%dx%d）。", args.Page, resp.Width, resp.Height),
		ImageData: base64.StdEncoding.EncodeToString(data),
		ImageMime: resp.Mime,
		Summary:   fmt.Sprintf("第 %d 页高清放大", args.Page),
	}, nil
}

type mathWitnessWireRequest struct {
	pytools.MathWitnessVerifyRequest
	QuestionNo string `json:"question_no,omitempty"`
}

type mathWitnessWireResponse struct {
	pytools.MathWitnessVerifyResponse
	QuestionNo              string   `json:"question_no,omitempty"`
	AllPropositionsVerified *bool    `json:"all_propositions_verified,omitempty"`
	VerifiedPropositions    []string `json:"verified_propositions,omitempty"`
	FalsifiedPropositions   []string `json:"falsified_propositions,omitempty"`
}

func execVerifyGeometryNumeric(ctx context.Context, cfg PyToolsBridgeConfig, rawArgs json.RawMessage) (ToolOutput, error) {
	var req mathWitnessWireRequest
	if err := json.Unmarshal(rawArgs, &req); err != nil {
		return ToolOutput{}, fmt.Errorf("verify_geometry_numeric 参数格式不合法: %w", err)
	}
	req.QuestionNo = qno.CanonicalSlotNo(req.QuestionNo)
	if req.TenantID == "" && cfg.TenantID != "" {
		req.TenantID = cfg.TenantID
	}
	if req.JobID == "" && cfg.JobID != "" {
		req.JobID = cfg.JobID
	}
	var resp mathWitnessWireResponse
	if err := cfg.PyTools.PostJSON(ctx, "/v2/math/verify-witness", req, &resp); err != nil {
		return ToolOutput{}, err
	}
	receiptValid := verifyMathWitnessReceiptAndClaims(ctx, cfg.PyTools, req, &resp)
	ctxSess := MathWitnessSessionFromContext(ctx)
	if ctxSess != nil {
		ctxSess.RecordWithDetails(req.QuestionNo, req.MathWitnessVerifyRequest, &resp.MathWitnessVerifyResponse, receiptValid, resp.AllPropositionsVerified)
	}
	if cfg.WitnessSession != nil && cfg.WitnessSession != ctxSess {
		cfg.WitnessSession.RecordWithDetails(req.QuestionNo, req.MathWitnessVerifyRequest, &resp.MathWitnessVerifyResponse, receiptValid, resp.AllPropositionsVerified)
	}
	encoded, _ := json.Marshal(resp)
	allQueriesOK := len(req.Queries) == 0 || resp.AllQueriesVerified
	allPropsOK := witnessResponsePropsOK(req, &resp)
	summary := "返回几何沙箱实测结果"
	if receiptValid {
		summary = "几何沙箱实测通过并签发回执"
	} else if resp.OK && resp.InvariantsPassed && (!allQueriesOK || !allPropsOK) {
		summary = "几何沙箱检出数值反例"
	}
	return ToolOutput{
		Text:    string(encoded),
		Summary: summary,
	}, nil
}

type mathReceiptClaims struct {
	TenantID              string   `json:"tenant_id"`
	JobID                 string   `json:"job_id"`
	QuestionNo            string   `json:"question_no"`
	PolicyVersion         string   `json:"policy_version"`
	Landlock              string   `json:"landlock"`
	Passed                bool     `json:"passed"`
	VerifiedPropositions  []string `json:"verified_propositions"`
	FalsifiedPropositions []string `json:"falsified_propositions"`
	VerifiedQueries       []struct {
		Name            string `json:"name"`
		CandidateSHA256 string `json:"candidate_sha256"`
	} `json:"verified_queries"`
}

func witnessResponsePropsOK(req mathWitnessWireRequest, resp *mathWitnessWireResponse) bool {
	if resp == nil || !resp.InvariantsPassed || len(resp.FalsifiedPropositions) > 0 {
		return false
	}
	if (len(req.Propositions) > 0 || len(resp.Propositions) > 0) &&
		resp.AllPropositionsVerified != nil && !*resp.AllPropositionsVerified {
		return false
	}
	for _, p := range resp.Propositions {
		if !p.Holds {
			return false
		}
	}
	return true
}

func sameTrimmedStringSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	sa := make([]string, len(a))
	sb := make([]string, len(b))
	for i := range a {
		sa[i] = strings.TrimSpace(a[i])
		sb[i] = strings.TrimSpace(b[i])
	}
	sort.Strings(sa)
	sort.Strings(sb)
	for i := range sa {
		if sa[i] != sb[i] {
			return false
		}
	}
	return true
}

func verifyMathWitnessReceiptAndClaims(
	ctx context.Context,
	py *pytools.Client,
	req mathWitnessWireRequest,
	resp *mathWitnessWireResponse,
) bool {
	if resp == nil || !resp.OK || !resp.InvariantsPassed || resp.Landlock != "enforced_zero_fs" {
		return false
	}
	if len(req.Queries)+len(req.Propositions) == 0 {
		return false
	}
	if len(req.Queries) > 0 && !resp.AllQueriesVerified {
		return false
	}
	if !witnessResponsePropsOK(req, resp) || !hasMathReceiptFormat(resp.MathGateReceipt) {
		return false
	}
	parts := strings.Split(strings.TrimSpace(resp.MathGateReceipt), ".")
	if len(parts) != 3 || parts[0] != "math-v1" {
		return false
	}
	body, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return false
	}
	if secret := strings.TrimSpace(os.Getenv("DIAGRAM_RECEIPT_SECRET")); secret != "" {
		mac := hmac.New(sha256.New, []byte(secret))
		_, _ = mac.Write(body)
		gotSig, hexErr := hex.DecodeString(parts[2])
		if hexErr != nil || !hmac.Equal(mac.Sum(nil), gotSig) {
			return false
		}
	} else {
		vr, verr := py.VerifyMathReceipt(ctx, resp.MathGateReceipt)
		if verr != nil || vr == nil || !vr.OK || !vr.Valid {
			return false
		}
	}
	var claims mathReceiptClaims
	if err := json.Unmarshal(body, &claims); err != nil {
		return false
	}
	if !claims.Passed || claims.PolicyVersion != "math-gate-v1" || claims.Landlock != "enforced_zero_fs" {
		return false
	}
	if claims.TenantID != strings.TrimSpace(req.TenantID) || claims.JobID != strings.TrimSpace(req.JobID) {
		return false
	}
	wantQNo := qno.CanonicalSlotNo(req.QuestionNo)
	if qno.CanonicalSlotNo(claims.QuestionNo) != wantQNo {
		return false
	}
	if resp.QuestionNo != "" && qno.CanonicalSlotNo(resp.QuestionNo) != wantQNo {
		return false
	}
	if len(claims.FalsifiedPropositions) > 0 {
		return false
	}
	if len(req.Propositions) > 0 && !sameTrimmedStringSet(claims.VerifiedPropositions, req.Propositions) {
		return false
	}
	if len(claims.VerifiedQueries) != len(req.Queries) {
		return false
	}
	for i, q := range req.Queries {
		sum := sha256.Sum256([]byte(q.CandidateExpr))
		if claims.VerifiedQueries[i].Name != q.Name || claims.VerifiedQueries[i].CandidateSHA256 != hex.EncodeToString(sum[:]) {
			return false
		}
	}
	return true
}

func execPyMathTool(ctx context.Context, py *pytools.Client, path string, rawArgs json.RawMessage) (ToolOutput, error) {
	var body any
	if err := json.Unmarshal(rawArgs, &body); err != nil {
		return ToolOutput{}, fmt.Errorf("数学工具参数无效: %w", err)
	}
	var out any
	if err := py.PostJSON(ctx, path, body, &out); err != nil {
		return ToolOutput{}, err
	}
	encoded, _ := json.Marshal(out)
	return ToolOutput{
		Text:    string(encoded),
		Summary: "返回数学验算结果",
	}, nil
}
