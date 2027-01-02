package papers

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type patchPaperQuestionRequest struct {
	EditMode          *string             `json:"editMode"`
	ExpectedUpdatedAt *string             `json:"expectedUpdatedAt"`
	No                *string             `json:"no"`
	Kind              *string             `json:"kind"`
	MaxScore          *float64            `json:"maxScore"`
	StemLatex         *string             `json:"stemLatex"`
	OptionsJson       *[]string           `json:"optionsJson"`
	StructuredOptions *[]StructuredOption `json:"structuredOptions"`
	OptionLayout      *string             `json:"optionLayout"`
	Parts             *[]QuestionPart     `json:"parts"`
	AnswerLatex       *string             `json:"answerLatex"`
	AnalysisLatex     *string             `json:"analysisLatex"`
	AnswerSource      *string             `json:"answerSource"`
	FigureKind        *string             `json:"figureKind"`
	DiagramSpec       json.RawMessage     `json:"diagramSpec"`
	FigureSvg         json.RawMessage     `json:"figureSvg"`
	VectorReviewed    *bool               `json:"vectorReviewed"`
	FigureTikz        json.RawMessage     `json:"figureTikz"`
	FigureCaption     json.RawMessage     `json:"figureCaption"`
	FigureMode        *string             `json:"figureMode"`
	KnowledgePoints   *[]string           `json:"knowledgePoints"`
	Rubric            *[]RubricItem       `json:"rubric"`
}

func (s *Service) handlePatchPaperQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qid, err := validateID(chi.URLParam(r, "qid"))
	if err != nil {
		return err
	}
	pq, err := s.q.GetPaperQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	return s.execPatchPaperQuestion(w, r, actor, pq.PaperID, pq.ID)
}

func (s *Service) handlePatchPaperQuestionByPaper(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	pid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	qid, err := validateID(chi.URLParam(r, "qid"))
	if err != nil {
		return err
	}
	if _, err := s.readPaper(r.Context(), actor, pid); err != nil {
		return err
	}
	pq, err := s.q.GetPaperQuestionByID(r.Context(), qid)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("题目不存在")
		}
		return err
	}
	if pq.PaperID != pid {
		return errNotFound("题目不存在")
	}
	return s.execPatchPaperQuestion(w, r, actor, pid, qid)
}

func parseOptionalNullableString(raw json.RawMessage) (set bool, val *string, err error) {
	if len(raw) == 0 {
		return false, nil, nil
	}
	t := strings.TrimSpace(string(raw))
	if t == "null" {
		return true, nil, nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return false, nil, errBadRequest("数据校验失败")
	}
	if strings.ContainsRune(s, 0) {
		return false, nil, errBadRequest("不允许包含 NUL 字符")
	}
	return true, &s, nil
}

func (s *Service) execPatchPaperQuestion(w http.ResponseWriter, r *http.Request, actor Actor, pid, qid string) error {
	var req patchPaperQuestionRequest
	if err := s.bridge.DecodeStrictJSON(w, r, 4<<20, &req); err != nil {
		return err
	}
	mode := "errata"
	if req.EditMode != nil && *req.EditMode != "" {
		switch *req.EditMode {
		case "errata", "sync_all":
			mode = "errata"
		case "fork_variant":
			mode = "fork_variant"
		default:
			return errBadRequest("数据校验失败")
		}
	}
	expTime, hasExp, err := parseExpectedUpdatedAt(derefStr(req.ExpectedUpdatedAt))
	if err != nil {
		return err
	}
	if req.No != nil {
		t := strings.TrimSpace(*req.No)
		if t == "" || len([]rune(t)) > 64 || strings.ContainsRune(t, 0) {
			return errBadRequest("数据校验失败")
		}
	}
	if req.Kind != nil && !isValidQuestionKind(*req.Kind) {
		return errBadRequest("数据校验失败")
	}
	if req.StemLatex != nil && (strings.TrimSpace(*req.StemLatex) == "" || strings.ContainsRune(*req.StemLatex, 0)) {
		return errBadRequest("数据校验失败")
	}
	if req.MaxScore != nil {
		if err := validateScore(*req.MaxScore); err != nil {
			return err
		}
	}
	if req.AnswerSource != nil && !isValidAnswerSource(*req.AnswerSource) {
		return errBadRequest("数据校验失败")
	}
	if req.FigureKind != nil && !isValidFigureKind(*req.FigureKind) {
		return errBadRequest("数据校验失败")
	}
	if req.FigureMode != nil && !isValidFigureMode(*req.FigureMode) {
		return errBadRequest("数据校验失败")
	}
	if req.OptionLayout != nil && !isValidOptionLayout(*req.OptionLayout) {
		return errBadRequest("数据校验失败")
	}
	if req.AnswerLatex != nil {
		if err := validateNoNul(*req.AnswerLatex); err != nil {
			return err
		}
	}
	if req.AnalysisLatex != nil {
		if err := validateNoNul(*req.AnalysisLatex); err != nil {
			return err
		}
	}
	if req.OptionsJson != nil {
		if err := validateOptionsJSON(*req.OptionsJson); err != nil {
			return err
		}
	}
	if req.StructuredOptions != nil {
		if err := validateStructuredOptions(*req.StructuredOptions); err != nil {
			return err
		}
	}
	var normParts []QuestionPart
	if req.Parts != nil {
		var err error
		normParts, err = normalizeAndValidateParts(*req.Parts)
		if err != nil {
			return err
		}
	}
	var normKP []string
	if req.KnowledgePoints != nil {
		var err error
		normKP, err = validateKnowledgePoints(*req.KnowledgePoints)
		if err != nil {
			return err
		}
	}
	var normRubric []RubricItem
	if req.Rubric != nil {
		var err error
		normRubric, err = validateRubric(*req.Rubric)
		if err != nil {
			return err
		}
	}
	var normDiagram []byte
	setDiagram := len(req.DiagramSpec) > 0
	if setDiagram {
		var err error
		normDiagram, err = validateDiagramSpec(req.DiagramSpec)
		if err != nil {
			return err
		}
	}
	setSvg, valSvg, err := parseOptionalNullableString(req.FigureSvg)
	if err != nil {
		return err
	}
	setTikz, valTikz, err := parseOptionalNullableString(req.FigureTikz)
	if err != nil {
		return err
	}
	setCap, valCap, err := parseOptionalNullableString(req.FigureCaption)
	if err != nil {
		return err
	}

	prePaper, err := s.readPaper(r.Context(), actor, pid)
	if err != nil {
		return err
	}
	autoEmbed := s.autoLocalEmbedEnabled(r.Context(), prePaper.OwnerID)

	type txOutcome struct {
		view    PaperQuestionView
		retired []string
	}
	res, err := withLockOrderRetry(r.Context(), func() (txOutcome, error) {
		tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
		if err != nil {
			return txOutcome{}, err
		}
		defer func() { _ = tx.Rollback(r.Context()) }()
		qtx := s.q.WithTx(tx)

		args, err := prepareQuestionEditTx(r.Context(), tx, qtx, editPrepInput{
			actor: actor, pid: pid, qid: qid, mode: mode, req: req,
			expTime: expTime, hasExp: hasExp, setSvg: setSvg, valSvg: valSvg,
			setTikz: setTikz, valTikz: valTikz, setCap: setCap, valCap: valCap,
			normParts: normParts, normKP: normKP, normRubric: normRubric,
			setDiagram: setDiagram, normDiagram: normDiagram,
			autoEmbed: autoEmbed, now: s.now(),
		})
		if err != nil {
			return txOutcome{}, err
		}
		view, indexQIDs, err := applyQuestionEditWriteTx(r.Context(), tx, qtx, args)
		if err != nil {
			return txOutcome{}, err
		}
		if len(indexQIDs) > 0 {
			if err := s.enqueueIndexVectorsTx(r.Context(), tx, indexQIDs, pid, args.livePaper.OwnerID); err != nil {
				return txOutcome{}, err
			}
		}
		if err := tx.Commit(r.Context()); err != nil {
			return txOutcome{}, err
		}
		var ret []string
		for k := range args.retired {
			ret = append(ret, k)
		}
		return txOutcome{view: view, retired: ret}, nil
	})
	if err != nil {
		return err
	}
	s.cleanupRetiredFigureKeys(r.Context(), res.retired)
	s.bridge.WriteJSON(w, http.StatusOK, res.view)
	return nil
}
