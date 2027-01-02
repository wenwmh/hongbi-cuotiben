package grader

import (
	"fmt"
	"regexp"
	"strings"
)

var (
	reTrailingReadNote  = regexp.MustCompile(`(?:\s*(?:\\quad|\\qquad)?\s*(?:\\text\{[^}]*\}|[（(](?:图中|注[：:]|ASA|SAS|AAS|SSS|HL)[^）)]*[）)]))+\s*$`)
	reLeadingConclusion = regexp.MustCompile(`^(?:\s*(?:\\therefore|∴|所以|故|因此|可得|从而|即|得|结论为|结论[：:]|[①②③④]|[（(]\d+[）)])\s*)+`)
	reProofRuleSuffix   = regexp.MustCompile(`\((?:ASA|SAS|AAS|SSS|HL)\)$`)
)

func stripProofRuleSuffix(canon string) string {
	return strings.TrimSpace(reProofRuleSuffix.ReplaceAllString(strings.TrimSpace(canon), ""))
}

func verdictLabelCN(v string) string {
	switch v {
	case "correct":
		return "正确"
	case "partial":
		return "半对"
	case "wrong":
		return "错误"
	case "blank":
		return "未作答"
	default:
		return "待定"
	}
}

func extractFinalWrittenConclusion(raw, stdAns string) string {
	s := strings.TrimSpace(StripNul(raw))
	if s == "" {
		return ""
	}
	s = reTrailingReadNote.ReplaceAllString(s, "")
	if !strings.ContainsAny(stdAns, ",，;；") {
		clauses := strings.FieldsFunc(s, func(r rune) bool {
			switch r {
			case '\n', '\r', '。', '；', ';', '，', ',':
				return true
			}
			return false
		})
		for i := len(clauses) - 1; i >= 0; i-- {
			c := strings.TrimSpace(reTrailingReadNote.ReplaceAllString(strings.TrimSpace(clauses[i]), ""))
			c = strings.TrimSpace(reLeadingConclusion.ReplaceAllString(c, ""))
			if c != "" {
				return c
			}
		}
	}
	return strings.TrimSpace(reLeadingConclusion.ReplaceAllString(s, ""))
}

func sameWrittenConclusionReading(primaryAns, blindReading string, standard *StandardItem, primaryVerdict, blindVerdict string) bool {
	if primaryVerdict != "correct" || blindVerdict != "correct" || standard == nil || standard.Kind != "written" {
		return false
	}
	if blankReading(primaryAns) || blankReading(blindReading) || hasAnswerContradictionOnCorrect(primaryAns, standard) {
		return false
	}
	stdAns := strings.TrimSpace(standard.AnswerLatex)
	pFinal := extractFinalWrittenConclusion(primaryAns, stdAns)
	bFinal := extractFinalWrittenConclusion(blindReading, stdAns)
	if pFinal == "" || bFinal == "" {
		return false
	}
	if CanonValueEqual(pFinal, bFinal) {
		return true
	}
	if stdAns != "" {
		if CanonValueEqual(pFinal, stdAns) && CanonValueEqual(bFinal, stdAns) {
			return true
		}
		stdCore := stripProofRuleSuffix(canonMathExpr(stdAns))
		if len([]rune(stdCore)) >= 4 {
			pCanon := stripProofRuleSuffix(canonMathExpr(primaryAns))
			bCanon := stripProofRuleSuffix(canonMathExpr(blindReading))
			if strings.Contains(pCanon, stdCore) && strings.Contains(bCanon, stdCore) {
				return true
			}
		}
	}
	return false
}

func partReadingsDiffer(a, b []GradedPartResult) bool {
	if HavePartResultsDisagreement(a, b) {
		return true
	}
	for _, p := range a {
		for _, other := range b {
			if NormalizeQuestionNo(p.PartNo) == NormalizeQuestionNo(other.PartNo) &&
				normalizeReading(p.StudentAnswerLatex) != normalizeReading(other.StudentAnswerLatex) {
				return true
			}
		}
	}
	return false
}

func primarySummary(row GradedQuestion) RecheckPrimarySummary {
	return RecheckPrimarySummary{
		QuestionNo: row.QuestionNo, Verdict: row.Verdict, Score: row.Score, MaxScore: row.MaxScore, Status: row.Status,
		StudentAnswerLatex: row.StudentAnswerLatex, SelectedOption: row.SelectedOption,
		StudentSteps: row.StudentSteps, StepScores: row.StepScores,
		PartResults: row.PartResults, ErrorTag: row.ErrorTag, Comment: row.Comment,
	}
}

func blankReading(value string) bool {
	switch strings.TrimSpace(value) {
	case "", "未作答", "空白", "未答":
		return true
	}
	return false
}

// ComparePrimaryAndBlindRecheck is the sole authority for agreement. Model
// assertions of agreement, including legacy "agreed" fields, are ignored.
func ComparePrimaryAndBlindRecheck(primary RecheckPrimarySummary, rc *QuestionRecheck, standard *StandardItem) {
	e := &rc.Evidence
	e.Primary = primary.StudentAnswerLatex
	if standard == nil {
		standard = &StandardItem{}
	}
	e.Rubric, e.Parts = standard.Rubric, standard.Parts
	if standard.Kind != "" {
		e.QuestionKind = standard.Kind
	}
	hasComplex := len(primary.PartResults) > 0 || len(primary.StepScores) > 0 || len(rc.PartResults) > 0 || len(rc.StepScores) > 0
	if isBinaryObjectiveQuestion(standard, primary.SelectedOption, hasComplex) {
		e.BinaryObjective = true
	}
	blind := ReadingOption{Reading: e.Reading, Outcome: rc.Verdict, EarnedScore: rc.Score, StepScores: rc.StepScores, PartScores: rc.PartResults}
	options := e.Alternatives[:0]
	for _, a := range e.Alternatives {
		// Missing evidence can collapse a duplicate UI option but never confirm a blind read.
		if !blind.SameGrade(a) || normalizeReading(blind.Reading) != normalizeReading(a.Reading) ||
			partReadingsDiffer(blind.PartScores, a.PartScores) {
			options = append(options, a)
		}
	}
	e.Alternatives = options
	reading := normalizeReading(e.Reading)
	sameReading := reading != "" && reading == normalizeReading(primary.StudentAnswerLatex)
	if !sameReading && sameWrittenConclusionReading(primary.StudentAnswerLatex, e.Reading, standard, primary.Verdict, rc.Verdict) {
		sameReading = true
	}
	if primary.Verdict == "blank" && rc.Verdict == "blank" {
		sameReading = primary.Score != nil && *primary.Score == 0 && rc.Score != nil && *rc.Score == 0 &&
			blankReading(primary.StudentAnswerLatex) && blankReading(e.Reading)
	}
	stepsDiffer, diffs := CompareRecheckStepScores(primary.StepScores, rc.StepScores)
	detailsMissing := len(standard.Rubric) > 0 && len(rc.StepScores) != len(standard.Rubric)
	for _, sp := range standard.Parts {
		for _, p := range rc.PartResults {
			if NormalizeQuestionNo(sp.PartNo) == NormalizeQuestionNo(p.PartNo) && len(sp.Rubric) > 0 && len(p.StepScores) != len(sp.Rubric) {
				detailsMissing = true
			}
		}
	}
	check := rawRecheckOutput{Reason: e.Reason, Issues: rc.Issues, Comment: rc.Comment}
	layoutOnly := primary.Status != "needs_review" && check.onlyLayoutIssues()
	rc.Status, rc.Agreed = "pending", false
	var issue string
	switch {
	case stepsDiffer || detailsMissing || haveStepScoreDisagreement(primary.StepScores, rc.StepScores):
		rc.AuditReason = "rubric_step_mismatch"
		issue = "采分点明细缺失或得分分布不同"
		if len(diffs) > 0 {
			issue += "：" + strings.Join(diffs, "；")
		}
	case partReadingsDiffer(primary.PartResults, rc.PartResults) || len(standard.Parts) > 0 && len(rc.PartResults) != len(standard.Parts):
		rc.AuditReason = "composite_part_mismatch"
		issue = "两次批阅的小问作答或判分明细不一致，请逐问核对。"
	case primary.MaxScore > 0 && !SameScore(primary.MaxScore, rc.MaxScore) || rc.Score == nil || !sameOptScore(primary.Score, rc.Score) || rc.Verdict != primary.Verdict || rc.Verdict == "review":
		rc.AuditReason = "score_or_verdict_mismatch"
		switch {
		case primary.MaxScore == 0:
			if primary.Verdict == "review" || rc.Verdict == "review" {
				issue = "字迹或关键推导存疑，请对照原卷裁定掌握情况。"
			} else {
				issue = fmt.Sprintf("初审判定为「%s」，独立复核判定为「%s」，请对照原卷裁定。", verdictLabelCN(primary.Verdict), verdictLabelCN(rc.Verdict))
			}
		case primary.Score == nil && rc.Score == nil:
			issue = "两次批阅均标记待人工赋分，请对照原卷裁定得分。"
		case sameOptScore(primary.Score, rc.Score) && primary.Verdict != rc.Verdict:
			issue = fmt.Sprintf("初审判定为「%s」，独立复核判定为「%s」，请核实判定。", verdictLabelCN(primary.Verdict), verdictLabelCN(rc.Verdict))
		default:
			issue = fmt.Sprintf("初审得分 %s，独立复核得分 %s，请核实判定。", fmtScore(primary.Score), fmtScore(rc.Score))
		}
	case !sameReading:
		rc.AuditReason = "reading_mismatch"
		issue = "两次批阅未能确认相同的作答，请核实原卷。"
	case len(options) > 0 || e.QuestionToTeacher != "" || hasUncertainReading(rc.Comment) ||
		(!layoutOnly && (len(rc.Issues) > 0 || e.Reason != "")):
		rc.AuditReason = "recheck_issues_flagged"
		e.HasIssues = true
		if len(rc.Issues) == 0 {
			issue = "请对照原卷核实独立复核提出的疑点。"
		}
	default:
		rc.Status, rc.Agreed, rc.AuditReason = "agreed", true, ""
		rc.Issues = []string{}
		e.Reason = ""
	}
	if issue != "" && len(rc.Issues) < 10 {
		rc.Issues = append(rc.Issues, TruncateRunes(issue, 500))
	}
}

func applyRecheck(row *GradedQuestion, rc *QuestionRecheck, audit *RecheckAuditRecord, std *StandardItem) {
	if rc != nil {
		// Reconciliation or a concurrent standard change can invalidate the
		// primary snapshot between the model call and the locked write.
		if rc.Agreed {
			ComparePrimaryAndBlindRecheck(primarySummary(*row), rc, std)
			if !rc.Agreed {
				audit.Status, audit.Reason = RecheckAuditDisagreed, rc.AuditReason
			}
		}
		audit.Evidence = &rc.Evidence
	}
	if std != nil && (len(std.Rubric) > 0 || len(std.Parts) > 0) {
		if audit.Evidence == nil {
			audit.Evidence = &ReviewEvidence{}
		}
		audit.Evidence.Rubric, audit.Evidence.Parts = std.Rubric, std.Parts
	}
	if len(row.FocusPartNos) > 0 {
		if audit.Evidence == nil {
			audit.Evidence = &ReviewEvidence{}
		}
		audit.Evidence.FocusPartNos = uniqueStrings(append(audit.Evidence.FocusPartNos, row.FocusPartNos...))
	}
	mergePrimaryReviewEvidence(row, rc, audit, std)
	isBinary := isBinaryObjectiveQuestion(std, row.SelectedOption, len(row.PartResults) > 0 || len(row.StepScores) > 0)
	if (isBinary || (std != nil && std.Kind != "")) && audit.Evidence != nil {
		if isBinary {
			audit.Evidence.BinaryObjective = true
		}
		if std != nil && std.Kind != "" && audit.Evidence.QuestionKind == "" {
			audit.Evidence.QuestionKind = std.Kind
		}
	}
	if row.HasIncompletePages || audit.Reason == "unlocated_missed" || audit.Reason == "incomplete_pages" ||
		audit.Reason == "missing_page" || audit.Reason == "pages_unavailable" {
		row.Status = "needs_review"
		return
	}
	if message := incompleteRecheckMessage(*audit); message != "" {
		row.Status = "needs_review"
		row.Comment = joinNonEmptyLines(row.Comment, message)
	}
	if rc == nil {
		return
	}
	row.Status = "needs_review"
	primaryRequestedReview := row.PrimaryStatus == "needs_review" ||
		strings.TrimSpace(row.QuestionToTeacher) != "" ||
		len(row.Alternatives) > 0
	if !primaryRequestedReview && row.HardGateReason == "" && rc.Agreed && rc.Status == "agreed" && audit.Status == RecheckAuditAgreed &&
		rc.Evidence.Reason != "missing_page" && !row.HasIncompletePages && !row.PageOverflowed &&
		len(row.DroppedPages) == 0 && row.SameWindowDuplicateCount == 0 &&
		ExtractResultPositionWarning(*row) == "" && !strings.Contains(row.Comment, CrossWindowReviewNote) &&
		!IsUnlocatedMissedResult(row.AIMeta, false, row.AnchorY, row.Score, row.Verdict, row.Pages, row.Comment) {
		row.Status = "ok"
	}
}

func mergePrimaryReviewEvidence(row *GradedQuestion, rc *QuestionRecheck, audit *RecheckAuditRecord, std *StandardItem) {
	if row == nil || audit == nil {
		return
	}
	q := TruncateRunes(strings.TrimSpace(StripNul(row.QuestionToTeacher)), 500)
	primEv := BuildPrimaryReviewEvidence(*row, std)
	var primAlts []ReadingOption
	if primEv != nil {
		primAlts = primEv.Alternatives
	}
	hardGate := strings.TrimSpace(row.HardGateReason)
	primaryNeedsRev := row.PrimaryStatus == "needs_review"
	if q == "" && len(primAlts) == 0 && hardGate == "" && !primaryNeedsRev {
		return
	}
	if audit.Evidence == nil {
		audit.Evidence = &ReviewEvidence{Primary: strings.TrimSpace(row.StudentAnswerLatex)}
	}
	if hardGate != "" && audit.Evidence.HardGateReason == "" {
		audit.Evidence.HardGateReason = hardGate
	}
	if primaryNeedsRev {
		audit.Evidence.PrimaryNeedsReview = true
	}
	if hardGate == "cohort_consensus" && audit.Evidence.DecisionSource == "" {
		audit.Evidence.DecisionSource = "cohort_consensus"
	}
	if q != "" {
		if audit.Evidence.QuestionToTeacher == "" {
			audit.Evidence.QuestionToTeacher = q
		} else if !strings.Contains(audit.Evidence.QuestionToTeacher, q) {
			audit.Evidence.QuestionToTeacher = TruncateRunes(audit.Evidence.QuestionToTeacher+"；"+q, 500)
		}
	}
	if len(primAlts) == 0 {
		return
	}
	var blind *ReadingOption
	if rc != nil {
		b := ReadingOption{
			Reading: rc.Evidence.Reading, Outcome: rc.Verdict, EarnedScore: rc.Score,
			StepScores: rc.StepScores, PartScores: rc.PartResults,
		}
		blind = &b
	}
	for _, a := range primAlts {
		if len(audit.Evidence.Alternatives) >= 3 {
			break
		}
		if blind != nil && blind.SameGrade(a) && normalizeReading(blind.Reading) == normalizeReading(a.Reading) &&
			!partReadingsDiffer(blind.PartScores, a.PartScores) {
			continue
		}
		dup := false
		for _, ex := range audit.Evidence.Alternatives {
			if ex.SameGrade(a) && normalizeReading(ex.Reading) == normalizeReading(a.Reading) &&
				!partReadingsDiffer(ex.PartScores, a.PartScores) {
				dup = true
				break
			}
		}
		if !dup {
			audit.Evidence.Alternatives = append(audit.Evidence.Alternatives, a)
		}
	}
}
