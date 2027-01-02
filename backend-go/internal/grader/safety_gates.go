package grader

import (
	"fmt"
	"math"
	"regexp"
	"strings"
)

var (
	reNegatedBenignClause = regexp.MustCompile(
		`(?:并?无|没有|未见|不存在|未发现|无需|不必|不用|未)(?:明显|任何|字迹|手写|其他|额外)?(?:涂改|划去|划掉|修改|擦除|模糊|不清|遗漏|漏写|缺失|错误|有误|问题|歧义|疑点|存疑|扣分|失分|复核|核对|确认)`,
	)
	reSelfContradictoryComment = regexp.MustCompile(
		`(?i)(?:无法(?:确定|判断|核实|辨认|看清|确认|判定)|不能(?:确定|判断|判定)|难以(?:确定|辨认|判断)|缺少(?:原题|题干|条件|配图|图形)|原题(?:被裁切|未拍全|缺失|不明)|题干(?:被裁切|未拍全|缺失|不明)|请(?:教师|老师|人工)(?:结合原卷)?(?:复核|核对|裁定|确认|判分)|建议(?:人工|教师)(?:复核|核对)|需(?:教师|老师|人工)(?:复核|核对|确认))`,
	)
	reMissingStemComment = regexp.MustCompile(
		`(?i)(?:缺少(?:原题|题干|条件)|(?:原题|题干)(?:被裁切|未拍全|缺失|不明)|无法(?:确定|判断|判定)[^。；\n]{0,16}(?:正误|对错|是否正确))`,
	)
	reHallucinatedStdClaim = regexp.MustCompile(
		`(?:但|而|其实|实际)?(?:标准答案|正确答案|正确结果|正确表达式|正确比值|正确值)(?:应为|应该是|为|是)[^，。；\n]+`,
	)
	reLatexLeftRight = regexp.MustCompile(`\\(?:(?:left|right|quad|qquad|displaystyle|textstyle)\b|[,;!: ])`)
	reLatexTextWrap  = regexp.MustCompile(`\\(?:mathrm|text|textbf|mathbf)\{([^{}]*)\}`)
	reLatexFrac      = regexp.MustCompile(`\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}`)
	reLatexSqrt      = regexp.MustCompile(`\\sqrt\{([^{}]+)\}`)
	reDegreeVariants = regexp.MustCompile(`(?:\^\{\\circ\}|\^\\circ|\\circ|度)`)
	reDirectedVec    = regexp.MustCompile(`\\(?:vec|overrightarrow)\{([A-Z]{2})\}`)
	reUpperSegPair   = regexp.MustCompile(`\b([A-Z]{2})\b`)
	reMultiBlankStem = regexp.MustCompile(`(?:_{3,}|\\underline\{[^}]*\})`)
	reMultiBlankAns  = regexp.MustCompile(`[;；\n]|(?:^|[^0-9]),(?:[^0-9]|$)`)
	reOpenEndedStd   = regexp.MustCompile(`略|开放|不唯一|合理即可|见解[析答]`)
)

func stripNegatedConcernClauses(text string) string {
	if strings.TrimSpace(text) == "" {
		return ""
	}
	return reNegatedBenignClause.ReplaceAllString(text, " ")
}

func isAtomicBinaryObjective(std *StandardItem) bool {
	if std == nil || len(std.Rubric) > 0 || len(std.Parts) > 0 {
		return false
	}
	switch std.Kind {
	case "boolean":
		return true
	case "choice":
		return isSingleChoiceAnswer(std.AnswerLatex)
	case "fill":
		if ambiguousFill.MatchString(std.AnswerLatex) || reMultiBlankAns.MatchString(std.AnswerLatex) {
			return false
		}
		if len(reMultiBlankStem.FindAllString(std.StemLatex, -1)) >= 2 {
			return false
		}
		return true
	}
	return false
}

func allMultiRootBranchesSimpleNumbers(val string) bool {
	parts := strings.Split(val, "|or|")
	if len(parts) < 2 {
		return false
	}
	for _, p := range parts {
		if _, ok := parseSimpleNumber(p); !ok {
			return false
		}
	}
	return true
}

func hasAnswerContradictionOnCorrect(studentRaw string, std *StandardItem) bool {
	if std == nil || strings.TrimSpace(std.AnswerLatex) == "" || reOpenEndedStd.MatchString(std.AnswerLatex) {
		return false
	}
	trimmedStu := strings.TrimSpace(studentRaw)
	if trimmedStu == "" {
		return false
	}
	if blankReading(trimmedStu) {
		return true
	}
	stu := parseCanonAnswer(studentRaw)
	ref := parseCanonAnswer(std.AnswerLatex)
	if stu.Value == "" || ref.Value == "" {
		return false
	}
	if ambiguousFill.MatchString(std.AnswerLatex) && std.Kind != "choice" && !strings.Contains(ref.Value, "|or|") {
		return false
	}
	// 1. Explicit LHS geometry segment mismatch (e.g. student wrote "CF/DG = k" when asked for "CE/DG").
	if stu.HasEqual && reUpperSegPair.MatchString(stu.LHS) {
		if ref.HasEqual && reUpperSegPair.MatchString(ref.LHS) && stu.LHS != ref.LHS {
			return true
		}
		stemNorm := canonMathExpr(std.StemLatex)
		if stemNorm != "" && !strings.Contains(stemNorm, stu.LHS) {
			for _, seg := range reUpperSegPair.FindAllString(stu.LHS, -1) {
				if !strings.Contains(stemNorm, seg) {
					return true
				}
			}
		}
	}
	// 2. Standard answer is a pure parameter/scalar (no uppercase geometric segment pairs like CF/DG),
	//    yet student's final value still contains unsimplified geometric segments (Liu Weixi: CF/DG vs k).
	if !reUpperSegPair.MatchString(ref.Value) && reUpperSegPair.MatchString(stu.Value) {
		return true
	}
	// 3. Multi-root vs single-root mismatch or concrete numeric / choice mismatch.
	if strings.Contains(ref.Value, "|or|") != strings.Contains(stu.Value, "|or|") {
		return true
	}
	if strings.Contains(ref.Value, "|or|") && strings.Contains(stu.Value, "|or|") {
		if allMultiRootBranchesSimpleNumbers(stu.Value) && allMultiRootBranchesSimpleNumbers(ref.Value) &&
			!multiRootSetsEqual(stu.Value, ref.Value) {
			return true
		}
	}
	if nf, ok1 := parseSimpleNumber(stu.Value); ok1 {
		if sf, ok2 := parseSimpleNumber(ref.Value); ok2 && math.Abs(nf-sf) > 1e-6 {
			return true
		}
	}
	if std.Kind == "choice" {
		stuLetters, ok1 := canonChoiceLetters(studentRaw)
		refLetters, ok2 := canonChoiceLetters(std.AnswerLatex)
		if ok1 && ok2 {
			return stuLetters != refLetters
		}
		if strings.ToUpper(stu.Value) != strings.ToUpper(ref.Value) {
			return true
		}
	}
	return false
}

func sanitizeContradictoryStdClaim(comment, stdAns string) string {
	if strings.TrimSpace(comment) == "" || strings.TrimSpace(stdAns) == "" {
		return comment
	}
	if !reHallucinatedStdClaim.MatchString(comment) {
		return comment
	}
	return strings.TrimSpace(reHallucinatedStdClaim.ReplaceAllString(comment, "最终结论与参考答案一致，但中间推导步骤存疑"))
}

// EnforceSafetyGates runs deterministic Gate-1 checks after score/part structural normalization.
func EnforceSafetyGates(row GradedQuestion, std *StandardItem) GradedQuestion {
	next := row

	// G1-1: Unrecognized / placeholder question_no hard block (e.g. "未识别题号").
	if IsPlaceholderQuestionNo(next.QuestionNo) {
		note := "题号无法识别（原题可能被裁切或未拍全），已拦截自动判分并转人工核对"
		next.Score = nil
		next.Verdict = "review"
		next.Status = "needs_review"
		next.HardGateReason = "placeholder_question_no"
		if !strings.Contains(next.Comment, "题号无法识别") {
			next.Comment = joinNonEmptyLines(next.Comment, note)
		}
		return next
	}

	// G1-2: Multi-window anchor conflict or unverified planar-geometry anchor holds penalized verdicts for review.
	if std != nil && std.HasConflict {
		next.Status = "needs_review"
		if next.HardGateReason == "" {
			next.HardGateReason = "anchor_conflict"
		}
		if next.QuestionToTeacher == "" {
			next.QuestionToTeacher = "本题批次草稿参考答案存在多窗口冲突，请人工确认判分标准"
		}
	}
	if std != nil && std.UnverifiedGeometry && next.Verdict != "correct" {
		next.Status = "needs_review"
		if next.HardGateReason == "" {
			next.HardGateReason = "unverified_geometry_anchor"
		}
		if next.QuestionToTeacher == "" {
			next.QuestionToTeacher = "本题平面几何 AI 定锚未取得数值沙箱验证回执，已对失分判定的答卷保留人工确认"
		}
	}

	// G1-3: Clause-scoped self-contradictory comment trap.
	filteredComment := stripNegatedConcernClauses(next.Comment)
	if reSelfContradictoryComment.MatchString(filteredComment) {
		next.Status = "needs_review"
		if std == nil && reMissingStemComment.MatchString(filteredComment) {
			next.Score = nil
			next.Verdict = "review"
			next.HardGateReason = "missing_stem_uncertainty"
		} else if next.HardGateReason == "" {
			next.HardGateReason = "comment_requests_review"
		}
	}

	// G1-4: Atomic single-answer objective items cannot receive partial credit.
	if isAtomicBinaryObjective(std) && next.MaxScore > 0 {
		if next.Verdict == "partial" || (next.Score != nil && *next.Score > 1e-6 && *next.Score < next.MaxScore-1e-6) {
			note := fmt.Sprintf("客观题无过程分采分点（原始 %s %s/%g），已拦截部分分并转人工确认", next.Verdict, fmtScore(next.Score), next.MaxScore)
			next.Score = nil
			next.Verdict = "review"
			next.Status = "needs_review"
			next.HardGateReason = "atomic_objective_partial"
			if !strings.Contains(next.Comment, note) {
				next.Comment = joinNonEmptyLines(next.Comment, note)
			}
			return next
		}
	}

	// G1-5: Final answer symbol / value verification & Verified-Conclusion protection (flat + composite parts).
	if std != nil && len(std.Parts) > 0 && len(next.PartResults) > 0 {
		partSpecByNo := make(map[string]StandardPartItem, len(std.Parts))
		for _, sp := range std.Parts {
			partSpecByNo[NormalizeQuestionNo(sp.PartNo)] = sp
		}
		var focusNos []string
		for i := range next.PartResults {
			pr := &next.PartResults[i]
			sp, ok := partSpecByNo[NormalizeQuestionNo(pr.PartNo)]
			if !ok || strings.TrimSpace(sp.AnswerLatex) == "" {
				continue
			}
			subStd := &StandardItem{No: sp.PartNo, Kind: sp.Kind, MaxScore: sp.MaxScore, StemLatex: sp.StemLatex, AnswerLatex: sp.AnswerLatex}
			if pr.Verdict == "correct" && hasAnswerContradictionOnCorrect(pr.StudentAnswerLatex, subStd) {
				next.Status = "needs_review"
				next.HardGateReason = "part_answer_symbol_mismatch"
				focusNos = append(focusNos, pr.PartNo)
				if next.QuestionToTeacher == "" {
					next.QuestionToTeacher = fmt.Sprintf("小问 %s 学生最终表达式「%s」与参考答案「%s」符号或数值不一致，请确认是否误判满分", pr.PartNo, TruncateRunes(pr.StudentAnswerLatex, 48), TruncateRunes(sp.AnswerLatex, 48))
				}
			} else if (pr.Verdict == "partial" || pr.Verdict == "wrong") && CanonValueEqual(pr.StudentAnswerLatex, sp.AnswerLatex) {
				pr.Comment = sanitizeContradictoryStdClaim(pr.Comment, sp.AnswerLatex)
				next.Comment = sanitizeContradictoryStdClaim(next.Comment, sp.AnswerLatex)
				next.Status = "needs_review"
				if next.HardGateReason == "" {
					next.HardGateReason = "part_matched_conclusion_penalized"
				}
				focusNos = append(focusNos, pr.PartNo)
				if next.QuestionToTeacher == "" {
					next.QuestionToTeacher = fmt.Sprintf("小问 %s 最终结论「%s」与标准答案一致，手写过程采用另解或存在跳步，请裁定给分方案", pr.PartNo, TruncateRunes(sp.AnswerLatex, 48))
				}
			}
		}
		if len(focusNos) > 0 {
			next.FocusPartNos = uniqueStrings(append(next.FocusPartNos, focusNos...))
		}
	} else if std != nil && strings.TrimSpace(std.AnswerLatex) != "" {
		stuAns := strings.TrimSpace(next.StudentAnswerLatex)
		if next.SelectedOption != nil && *next.SelectedOption != "" && std.Kind == "choice" {
			stuAns = *next.SelectedOption
		}
		if next.Verdict == "correct" && hasAnswerContradictionOnCorrect(stuAns, std) {
			next.Status = "needs_review"
			next.HardGateReason = "answer_symbol_mismatch"
			if next.QuestionToTeacher == "" {
				next.QuestionToTeacher = fmt.Sprintf("学生最终答案「%s」与参考答案「%s」符号或数值不一致，请核对是否误判正确", TruncateRunes(stuAns, 48), TruncateRunes(std.AnswerLatex, 48))
			}
		} else if (next.Verdict == "partial" || next.Verdict == "wrong") && CanonValueEqual(stuAns, std.AnswerLatex) {
			next.Comment = sanitizeContradictoryStdClaim(next.Comment, std.AnswerLatex)
			next.Status = "needs_review"
			if next.HardGateReason == "" {
				next.HardGateReason = "matched_conclusion_penalized"
			}
			if next.QuestionToTeacher == "" {
				next.QuestionToTeacher = fmt.Sprintf("学生最终结论「%s」与参考答案一致，手写推导采用另解或步骤精简，请确认判分方案", TruncateRunes(std.AnswerLatex, 48))
			}
		}
	}

	return next
}
