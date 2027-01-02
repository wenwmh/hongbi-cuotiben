package grader

import (
	"context"
	"net/http"
	"regexp"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"golang.org/x/text/unicode/norm"
)

var (
	studentDirectGiveawayRe = regexp.MustCompile(`(?i)(?:标准答案|最终答案|正确答案)\s*(?:是|为|:|：|=)`)
	singleCharBadTailRe     = regexp.MustCompile(`^(?:[0-9a-zA-Z]|\.[0-9]|\s*/\s*[0-9]|\s*(?:个|步|种|次|组|条|项|行|列|题|页|分|元|名|位|处|类|倍|根|解))`)
	studentProofOnlyAnsRe   = regexp.MustCompile(`^(?:证明)?(?:见解析|略|如上|证明略|证明过程略|成立)[。.!！]?$`)
	singleCharCleanReplacer = strings.NewReplacer("$", "", "{", "", "}", "", "（", "(", "）", ")")
)

type correctionCheckReq struct {
	CorrectionIndex *int    `json:"correctionIndex"`
	Answer          *string `json:"answer"`
	Note            *string `json:"note"`
	ImageData       *string `json:"imageData"`
	ImageMime       *string `json:"imageMime"`
	SaveCorrection  *bool   `json:"saveCorrection"`
}

type correctionCheckModelOut struct {
	Verdict         string   `json:"verdict"`
	Summary         string   `json:"summary"`
	MissingPoints   []string `json:"missingPoints"`
	SuggestMastered bool     `json:"suggestMastered"`
}

type correctionCheckResp struct {
	Review  CorrectionAIReview `json:"review"`
	Mistake any                `json:"mistake"`
}

// Route #6: POST /api/mistakes/{id}/corrections/check
func (s *Service) handleTeacherCorrectionCheck(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	id, err := validateIDParam(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req correctionCheckReq
	if err := s.bridge.DecodeStrictJSON(w, r, ImageJSONBodyLimit, &req); err != nil {
		return err
	}
	if err := validateCorrectionCheckReq(req); err != nil {
		return err
	}
	mRow, err := s.q.GetMistakeByID(r.Context(), id)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, mRow.OwnerID); err != nil {
		return err
	}
	m := rowFromGetMistake(mRow)
	effMistake := m
	if preEnriched, pErr := s.attachTeacherSources(r.Context(), []mistakeDBRow{m}, nil); pErr == nil && len(preEnriched) > 0 {
		effMistake.AnalysisLatex = preEnriched[0].AnalysisLatex
	}
	if hasUnresolvedAIWarningText(effMistake.AnalysisLatex) {
		effMistake.AnalysisLatex = ""
	}

	opCtx, cancel := context.WithTimeout(r.Context(), s.checkTimeout)
	defer cancel()
	review, updated, err := s.reviewMistakeCorrection(opCtx, reviewCorrectionParams{
		actorID:             actor.ID,
		modelOwnerID:        m.OwnerID,
		mistake:             effMistake,
		input:               req,
		hideReferenceAnswer: false,
		allowFallback:       true,
	})
	if err != nil {
		return s.mapAIError(r.Context(), opCtx, err, "AI 订正复批超时，请稍后重试")
	}
	enriched, err := s.attachTeacherSources(r.Context(), []mistakeDBRow{updated}, nil)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, correctionCheckResp{Review: review, Mistake: enriched[0]})
	return nil
}

// Route #10: POST /api/student/mistakes/{id}/corrections/check
func (s *Service) handleStudentCorrectionCheck(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	id, err := validateIDParam(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	var req correctionCheckReq
	if err := s.bridge.DecodeStrictJSON(w, r, ImageJSONBodyLimit, &req); err != nil {
		return err
	}
	if err := validateCorrectionCheckReq(req); err != nil {
		return err
	}

	m, err := s.readStudentMistake(r.Context(), actor.ID, id)
	if err != nil {
		return err
	}
	preEnriched, err := s.enrichStudentMistakes(r.Context(), actor.ID, []mistakeDBRow{m}, nil)
	if err != nil {
		return err
	}
	hideRef := m.QuestionResultID != nil || m.PaperQuestionID != nil || m.QuestionID != nil || hasNonEmptyJSONArr(m.HistoryResultIDs)
	if len(preEnriched) > 0 && preEnriched[0].Source != nil {
		hideRef = !preEnriched[0].Source.ShowAnswers
	}
	if hideRef && req.SaveCorrection != nil && !*req.SaveCorrection {
		return errForbidden("当前作业暂未公开标准答案，不支持无痕试答，请正式提交保存订正")
	}
	var secrets []string
	var isChoice, maskCorrectOracle bool
	if hideRef {
		var qKind string
		var hasRubric bool
		secrets, qKind, hasRubric = s.loadMistakeAnswerMeta(r.Context(), actor.ID, m)
		var view StudentMistakeView
		if len(preEnriched) > 0 {
			view = preEnriched[0]
		}
		isChoice = isObjectiveChoiceStudentMistake(view, secrets) || qKind == "choice"
		maskCorrectOracle = isAntiOracleStudentMistake(view, qKind, secrets, hasRubric)
	}
	effMistake := m
	if hideRef {
		effMistake.AnalysisLatex = ""
	} else if len(preEnriched) > 0 {
		effMistake.AnalysisLatex = preEnriched[0].AnalysisLatex
	}
	if len(preEnriched) > 0 && !preEnriched[0].HasFigureImage {
		effMistake.FigureImageKey = nil
	}

	opCtx, cancel := context.WithTimeout(r.Context(), s.checkTimeout)
	defer cancel()
	review, updated, err := s.reviewMistakeCorrection(opCtx, reviewCorrectionParams{
		actorID:             actor.ID,
		modelOwnerID:        actor.ID,
		isStudent:           true,
		mistake:             effMistake,
		input:               req,
		hideReferenceAnswer: hideRef,
		secretAnswers:       secrets,
		isObjectiveChoice:   isChoice,
		markAntiOracle:      maskCorrectOracle,
		allowFallback:       true,
	})
	if err != nil {
		return s.mapAIError(r.Context(), opCtx, err, "AI 订正复批超时，请稍后重试")
	}
	enriched, err := s.enrichStudentMistakes(r.Context(), actor.ID, []mistakeDBRow{updated}, nil)
	if err != nil {
		return err
	}
	clientReview := review
	clientReview.AntiOracle = false
	if hideRef && maskCorrectOracle && clientReview.Verdict == "correct" {
		clientReview.Verdict = "partial"
		clientReview.SuggestMastered = false
		if isChoice {
			clientReview.Summary = "当前作业尚未公开标准答案，系统已记录你的订正过程，待老师公布答案后可核对最终选项。"
		} else {
			clientReview.Summary = "当前作业尚未公开标准答案，系统已记录你的订正过程，待老师公布答案后可核对最终结果。"
		}
		clientReview.MissingPoints = []string{}
	}
	if len(enriched) > 0 {
		for i := range enriched[0].Corrections {
			rev := enriched[0].Corrections[i].AIReview
			if rev == nil {
				continue
			}
			cp := *rev
			cp.AntiOracle = false
			if hideRef && maskCorrectOracle && cp.Verdict == "correct" {
				cp.Verdict = "partial"
				cp.SuggestMastered = false
				cp.Summary = ""
				cp.MissingPoints = []string{}
			}
			enriched[0].Corrections[i].AIReview = &cp
		}
	}
	s.bridge.WriteJSON(w, http.StatusOK, correctionCheckResp{Review: clientReview, Mistake: enriched[0]})
	return nil
}

func validateCorrectionCheckReq(req correctionCheckReq) error {
	if req.CorrectionIndex != nil && *req.CorrectionIndex < 0 {
		return errBadRequest("数据校验失败")
	}
	hasData := req.ImageData != nil && strings.TrimSpace(*req.ImageData) != ""
	hasMime := req.ImageMime != nil && strings.TrimSpace(*req.ImageMime) != ""
	if hasData != hasMime {
		return errBadRequest("上传订正图片时必须同时提供 imageData 与 imageMime")
	}
	if hasMime {
		m := strings.TrimSpace(*req.ImageMime)
		if m != "image/jpeg" && m != "image/png" && m != "image/webp" {
			return errBadRequest("图片文件格式无效，仅支持 JPEG / PNG / WebP")
		}
	}
	if req.Answer != nil {
		if strings.ContainsRune(*req.Answer, 0) || len([]rune(*req.Answer)) > 100000 {
			return errBadRequest("数据校验失败")
		}
	}
	if req.Note != nil {
		if strings.ContainsRune(*req.Note, 0) || len([]rune(*req.Note)) > 4000 {
			return errBadRequest("数据校验失败")
		}
	}
	return nil
}

func matchesSingleCharSecretAnswer(text, normSec string) bool {
	cleaned := singleCharCleanReplacer.Replace(strings.ToLower(text))
	re := regexp.MustCompile(`(?:等于|结果为|结果是|答案是|答案为|值为|值是|得到|得|为|是|=)\s*` + regexp.QuoteMeta(normSec))
	for _, loc := range re.FindAllStringIndex(cleaned, -1) {
		if !singleCharBadTailRe.MatchString(cleaned[loc[1]:]) {
			return true
		}
	}
	return false
}

func leaksStudentHiddenAnswer(text string, secretAnswers []string) bool {
	if studentDirectGiveawayRe.MatchString(text) {
		return true
	}
	normStr := func(s string) string {
		var b strings.Builder
		for _, r := range strings.ToLower(s) {
			switch r {
			case ' ', '\t', '\r', '\n', '$', '{', '}', '\\':
				continue
			default:
				b.WriteRune(r)
			}
		}
		return b.String()
	}
	normText := normStr(text)
	if normText == "" {
		return false
	}
	for _, sec := range secretAnswers {
		normSec := normStr(sec)
		if normSec == "" {
			continue
		}
		if len([]rune(normSec)) >= 2 && strings.Contains(normText, normSec) {
			return true
		}
		if len([]rune(normSec)) == 1 && matchesSingleCharSecretAnswer(text, normSec) {
			return true
		}
		if letters, ok := canonChoiceLetters(sec); ok && len(letters) >= 1 {
			if strings.Contains(text, "选"+letters) || strings.Contains(text, "选 "+letters) ||
				strings.Contains(text, "选项"+letters+"正确") || strings.Contains(text, "答案"+letters) {
				return true
			}
		}
	}
	return false
}

func isBooleanAnswerValue(raw string) bool {
	s := strings.ToUpper(strings.TrimSpace(norm.NFKC.String(stripOuterMathDelims(raw))))
	s = strings.TrimRight(strings.TrimSpace(reLatexTextWrap.ReplaceAllString(s, "$1")), "。.，,；;")
	switch s {
	case "对", "错", "正确", "错误", "√", "✓", "✔", "×", "✗", "✘", "TRUE", "FALSE", "T", "F", "YES", "NO", "是", "否":
		return true
	}
	return false
}

func isShortSingleValueObjectiveAnswer(raw string) bool {
	s := strings.TrimSpace(norm.NFKC.String(stripOuterMathDelims(raw)))
	s = strings.TrimRight(strings.TrimSpace(reLatexTextWrap.ReplaceAllString(s, "$1")), "。.，,；;")
	if s == "" || studentProofOnlyAnsRe.MatchString(s) || strings.ContainsAny(s, ";；\n") ||
		strings.Contains(s, "证明") || strings.Contains(s, "解：") || strings.Contains(s, "因为") ||
		strings.Contains(s, "所以") || strings.Contains(s, "∵") || strings.Contains(s, "∴") {
		return false
	}
	compact := strings.NewReplacer("$", "", "{", "", "}", "", "\\", "", " ", "", "\t", "").Replace(s)
	return len([]rune(compact)) <= 24
}

func isObjectiveChoiceStudentMistake(view StudentMistakeView, secretAnswers []string) bool {
	if hasNonEmptyJSONArr(view.OptionsJson) || hasNonEmptyJSONArr(view.StructuredOptions) {
		return true
	}
	for _, sec := range secretAnswers {
		if _, ok := canonChoiceLetters(sec); ok {
			return true
		}
	}
	return false
}

func isAntiOracleStudentMistake(view StudentMistakeView, kind string, secretAnswers []string, hasRubric bool) bool {
	if isObjectiveChoiceStudentMistake(view, secretAnswers) || kind == "choice" || kind == "boolean" {
		return true
	}
	for _, sec := range secretAnswers {
		if isBooleanAnswerValue(sec) {
			return true
		}
	}
	if hasRubric {
		return false
	}
	if kind == "fill" && len(secretAnswers) == 0 {
		return true
	}
	if hasNonEmptyJSONArr(view.Parts) || len(secretAnswers) == 0 {
		return false
	}
	hasShort := false
	for _, sec := range secretAnswers {
		if strings.TrimSpace(sec) == "" {
			continue
		}
		if isShortSingleValueObjectiveAnswer(sec) {
			hasShort = true
		} else {
			return false
		}
	}
	return hasShort
}
