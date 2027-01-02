package agent

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

type mathWitnessWireRequest struct {
	pytools.MathWitnessVerifyRequest
}

type mathWitnessWireResponse struct {
	pytools.MathWitnessVerifyResponse
}

func recordToWitnessSessions(ctx context.Context, cfg PyToolsBridgeConfig, fn func(s *MathWitnessSession)) {
	ctxSess := MathWitnessSessionFromContext(ctx)
	if ctxSess != nil {
		fn(ctxSess)
	}
	if cfg.WitnessSession != nil && cfg.WitnessSession != ctxSess {
		fn(cfg.WitnessSession)
	}
}

func execVerifyGeometryNumeric(ctx context.Context, cfg PyToolsBridgeConfig, rawArgs json.RawMessage) (ToolOutput, error) {
	var req mathWitnessWireRequest
	if err := json.Unmarshal(rawArgs, &req); err != nil {
		return ToolOutput{}, fmt.Errorf("verify_geometry_numeric 参数格式不合法: %w", err)
	}
	req.SlotID = normalizeSlotID(req.SlotID)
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
	recordToWitnessSessions(ctx, cfg, func(s *MathWitnessSession) {
		s.RecordWithSlotAndDetails(
			req.SlotID,
			req.QuestionNo,
			req.MathWitnessVerifyRequest,
			&resp.MathWitnessVerifyResponse,
			receiptValid,
			resp.AllPropositionsVerified,
		)
	})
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
	SlotID                string   `json:"slot_id"`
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
	wantSlot := normalizeSlotID(req.SlotID)
	if normalizeSlotID(claims.SlotID) != wantSlot {
		return false
	}
	if resp.SlotID != "" && normalizeSlotID(resp.SlotID) != wantSlot {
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

func execVerifyMathTool(ctx context.Context, cfg PyToolsBridgeConfig, rawArgs json.RawMessage) (ToolOutput, error) {
	var args struct {
		SlotID         string   `json:"slot_id,omitempty"`
		QuestionNo     string   `json:"question_no,omitempty"`
		StudentLatex   string   `json:"student_latex"`
		ReferenceLatex string   `json:"reference_latex"`
		Domain         string   `json:"domain,omitempty"`
		Variables      []string `json:"variables,omitempty"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return ToolOutput{}, fmt.Errorf("verify_math 参数无效: %w", err)
	}
	req := pytools.MathEquivalenceRequest{
		StudentLatex:   args.StudentLatex,
		ReferenceLatex: args.ReferenceLatex,
		Domain:         args.Domain,
		Variables:      args.Variables,
	}
	resp, err := cfg.PyTools.VerifyEquivalenceWithRequest(ctx, req)
	if err != nil {
		return ToolOutput{}, err
	}
	summary := "返回数学验算结果"
	if resp.Equivalent != nil {
		reason := strings.TrimSpace(resp.Reason)
		if reason == "" && len(resp.Counterexample) > 0 {
			if rawCE, jerr := json.Marshal(resp.Counterexample); jerr == nil {
				reason = "counterexample=" + string(rawCE)
			}
		}
		recordToWitnessSessions(ctx, cfg, func(s *MathWitnessSession) {
			s.RecordAlgebraEquivalence(args.SlotID, args.QuestionNo, args.StudentLatex, args.ReferenceLatex, *resp.Equivalent, reason)
		})
		if *resp.Equivalent {
			summary = "数学验算确认等价"
		} else {
			summary = "数学验算检出不等价反例"
		}
	}
	encoded, _ := json.Marshal(resp)
	return ToolOutput{Text: string(encoded), Summary: summary}, nil
}

func execVerifyStepChainTool(ctx context.Context, cfg PyToolsBridgeConfig, rawArgs json.RawMessage) (ToolOutput, error) {
	var args struct {
		SlotID     string   `json:"slot_id,omitempty"`
		QuestionNo string   `json:"question_no,omitempty"`
		Steps      []string `json:"steps"`
		Domain     string   `json:"domain,omitempty"`
		Variables  []string `json:"variables,omitempty"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return ToolOutput{}, fmt.Errorf("verify_step_chain 参数无效: %w", err)
	}
	req := pytools.MathStepChainRequest{
		Steps:     args.Steps,
		Domain:    args.Domain,
		Variables: args.Variables,
	}
	resp, err := cfg.PyTools.VerifyStepChain(ctx, req)
	if err != nil {
		return ToolOutput{}, err
	}
	summary := "返回步骤链验算结果"
	if resp.AllEquivalent != nil {
		targetStep := ""
		if *resp.AllEquivalent {
			if len(args.Steps) > 0 {
				targetStep = args.Steps[len(args.Steps)-1]
			}
			summary = "步骤链验算全部等价"
		} else {
			if resp.FirstErrorIndex != nil && *resp.FirstErrorIndex >= 1 && *resp.FirstErrorIndex <= len(args.Steps) {
				targetStep = args.Steps[*resp.FirstErrorIndex-1]
			} else if len(args.Steps) > 0 {
				targetStep = args.Steps[len(args.Steps)-1]
			}
			summary = "步骤链验算检出错误变形步骤"
		}
		recordToWitnessSessions(ctx, cfg, func(s *MathWitnessSession) {
			s.RecordStepChainResult(args.SlotID, args.QuestionNo, *resp.AllEquivalent, targetStep)
		})
	}
	encoded, _ := json.Marshal(resp)
	return ToolOutput{Text: string(encoded), Summary: summary}, nil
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
