package extract

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

type recognizeQuestionReq struct {
	Image *struct {
		Mime string `json:"mime"`
		Data string `json:"data"`
	} `json:"image"`
	CheckDuplicates *bool `json:"checkDuplicates"`
}

func (s *Service) handleRecognizeQuestion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.requireTeacher(r)
	if err != nil {
		return err
	}
	if err := s.limitUpload(actor.ID); err != nil {
		return err
	}

	var req recognizeQuestionReq
	if err := assets.DecodeStrictJSON(w, r, assets.ImageJSONBodyLimit, &req); err != nil {
		return err
	}
	if req.Image == nil || len(req.Image.Data) < 4 || len(req.Image.Data) > 8_000_000 {
		return assets.ErrBadRequest("数据校验失败")
	}
	switch req.Image.Mime {
	case "image/jpeg", "image/png", "image/webp":
	default:
		return assets.ErrBadRequest("数据校验失败")
	}
	origBuf, err := base64.StdEncoding.DecodeString(req.Image.Data)
	if err != nil || len(origBuf) == 0 || len(origBuf) > recognizeImageMaxBytes {
		return assets.ErrBadRequest("图片文件无效或超出大小限制")
	}
	mime, _, ok := assets.SniffAllowedUpload(origBuf)
	if !ok || (mime != "image/jpeg" && mime != "image/png" && mime != "image/webp") {
		return assets.ErrBadRequest("图片格式无效，仅支持 JPEG / PNG / WebP")
	}
	srcImg, err := assets.DecodeImageBounded(origBuf, assets.MaxDecodeImageDim, assets.MaxAuditImagePixels)
	if err != nil {
		return assets.ErrBadRequest("图片文件已损坏或无法解析，请重新上传有效的 JPEG / PNG / WebP 图片")
	}
	modelImgBuf, modelMime := origBuf, mime
	if b := srcImg.Bounds(); b.Dx() > 1280 || b.Dy() > 1280 {
		if scaled := resizeImageMaxEdgeJPEG(srcImg, 1280, 86); len(scaled) > 0 {
			modelImgBuf, modelMime = scaled, "image/jpeg"
		}
	}

	opCtx, cancel := context.WithTimeout(r.Context(), interactiveAITimeout)
	defer cancel()
	modelCfg, err := ResolveModelConfig(opCtx, s.q, s.box, actor.ID, "", "paper", true)
	if err != nil {
		return assets.ErrConflict(err.Error())
	}
	if err := s.limitAI(actor.ID); err != nil {
		return err
	}

	runRes, err := s.engine.Run(opCtx, agent.RunRequest{
		Config:          *modelCfg,
		SystemPrompt:    composeSingleQuestionPrompt(),
		UserPrompt:      "请高保真识别附图中的单道题目，返回完整 LaTeX 题干、选项、复合小问、答案、解析、知识点与配图坐标（如有图）。",
		Pages:           []agent.PageImage{{Page: 1, Data: base64.StdEncoding.EncodeToString(modelImgBuf), MimeType: modelMime, Label: "单题拍照图片"}},
		PageLabelPrefix: "单题拍照图片",
		OutputSchema:    singleQuestionSchema(),
		ImageDetail:     agent.ImageDetailHigh,
		Validate:        validateSingleQuestionRaw,
		OnMeta: func(m agent.AIMeta) {
			if s.recordAuxUsage != nil {
				s.recordAuxUsage(actor.ID, m)
			}
		},
	})
	if err != nil {
		if aerr := assertNotAborted(r.Context(), opCtx, "拍照识别超时，请重试"); aerr != nil {
			return aerr
		}
		return err
	}

	rec := runRes.Data.(recognizedSingleQ)
	// Stage-2 vector synthesis for programmatic diagrams (stem + option diagrams, bounded budget).
	deadline, _ := opCtx.Deadline()
	stage2Deadline := deadline.Add(-3 * time.Second)
	stage2Ctx, cancelStage2 := context.WithDeadline(opCtx, stage2Deadline)
	defer cancelStage2()
	if rec.FigureBBox != nil && IsProgrammaticDiagramKind(rec.FigureKind) {
		var partRefs []DiagramPartRef
		for _, p := range rec.Parts {
			partRefs = append(partRefs, DiagramPartRef{PartNo: p.PartNo, StemLatex: p.StemLatex})
		}
		loadRef := func(_ context.Context) (*agent.PageImage, error) {
			cropped := cropImageInMemory(srcImg, *rec.FigureBBox)
			if len(cropped) == 0 {
				return nil, nil
			}
			return &agent.PageImage{
				Page: 1, Data: base64.StdEncoding.EncodeToString(cropped),
				MimeType: "image/jpeg", Label: "原题局部配图参考",
			}, nil
		}
		synth, synthErr := SynthesizeQuestionDiagram(stage2Ctx, SynthesizeDiagramInput{
			Engine: s.engine, Config: *modelCfg, PyTools: s.py,
			StemLatex: rec.StemLatex, Parts: partRefs, FigureKind: rec.FigureKind,
			LoadReferenceImage: loadRef, MaxModelCalls: 2,
			OnMeta: func(m agent.AIMeta) {
				if s.recordAuxUsage != nil {
					s.recordAuxUsage(actor.ID, m)
				}
			},
		})
		if synth != nil {
			svg, tikz := synth.FigureSvg, synth.FigureTikz
			rec.FigureSvg = &svg
			rec.FigureTikz = &tikz
			rec.DiagramSpec = synth.DiagramSpec
			rec.FigureMode = "svg"
		} else if synthErr != nil {
			reason := synthErr.Error()
			if errors.Is(synthErr, context.DeadlineExceeded) {
				reason = "配图待审：生成或复核超时。请重绘或提供合规 SVG"
			}
			rec.DiagramSpec = map[string]any{"pending_reason": reason}
		}
	}
	if s.py != nil && len(rec.OptionFigures) > 0 && time.Until(stage2Deadline) > time.Second {
		s.synthesizeRecognizedOptionDiagrams(stage2Ctx, actor.ID, *modelCfg, srcImg, &rec, stage2Deadline)
	}

	var croppedFigure map[string]string
	var croppedFigureBuf []byte
	if rec.FigureBBox != nil && rec.FigureKind == "illustration" {
		cropped := cropImageInMemory(srcImg, *rec.FigureBBox)
		if len(cropped) > 0 && rec.FigureKind == "illustration" && s.py != nil {
			if cleaned, cerr := s.py.CleanIllustrationCrop(opCtx, cropped, "default", true); cerr == nil && cleaned.Data != "" {
				if dec, derr := base64.StdEncoding.DecodeString(cleaned.Data); derr == nil && len(dec) > 0 {
					cropped = dec
				}
			}
		}
		if len(cropped) > 0 {
			croppedFigureBuf = cropped
			croppedFigure = map[string]string{"mime": "image/jpeg", "data": base64.StdEncoding.EncodeToString(cropped)}
		}
	}

	croppedOptionFigures := make([]map[string]any, 0)
	for _, om := range rec.OptionFigures {
		if om.FigureBBox == nil || om.FigureKind != "illustration" || IsProgrammaticDiagramKind(rec.FigureKind) {
			continue
		}
		cropped := cropImageInMemory(srcImg, *om.FigureBBox)
		if len(cropped) == 0 {
			continue
		}
		if s.py != nil {
			if cleaned, cerr := s.py.CleanIllustrationCrop(opCtx, cropped, "option", true); cerr == nil && cleaned.Data != "" {
				if dec, derr := base64.StdEncoding.DecodeString(cleaned.Data); derr == nil && len(dec) > 0 {
					cropped = dec
				}
			}
		}
		entry := map[string]any{
			"optionKey": strings.ToUpper(om.OptionKey),
			"mime":      "image/jpeg",
			"data":      base64.StdEncoding.EncodeToString(cropped),
		}
		if om.PartID != "" {
			entry["partId"] = om.PartID
		}
		croppedOptionFigures = append(croppedOptionFigures, entry)
	}

	// Fallback auto-split for in_stem_figure 4-panel graphic choice strips.
	if len(croppedOptionFigures) == 0 &&
		rec.Kind == "choice" &&
		rec.OptionLayout == "in_stem_figure" &&
		rec.FigureSvg == nil &&
		len(rec.DiagramSpec) == 0 &&
		len(croppedFigureBuf) > 0 &&
		reGraphicChoiceStripStem.MatchString(rec.StemLatex) {
		optKeys := []string{"A", "B", "C", "D"}
		if len(rec.StructuredOptions) >= 2 && len(rec.StructuredOptions) <= 6 {
			optKeys = make([]string, len(rec.StructuredOptions))
			for i, o := range rec.StructuredOptions {
				optKeys[i] = strings.ToUpper(strings.TrimSpace(o.Key))
			}
		}
		if slices, ok := callSplitOptionStrip(opCtx, s.py, croppedFigureBuf, len(optKeys)); ok {
			for i, k := range optKeys {
				croppedOptionFigures = append(croppedOptionFigures, map[string]any{
					"optionKey": k,
					"mime":      "image/jpeg",
					"data":      base64.StdEncoding.EncodeToString(slices[i]),
				})
			}
			croppedFigure = nil
			rec.OptionLayout = "inline-4"
			if len(rec.StructuredOptions) == 0 {
				for _, k := range optKeys {
					rec.StructuredOptions = append(rec.StructuredOptions, figures.StructuredOption{Key: k})
				}
			}
		}
	}

	checkDups := true
	if req.CheckDuplicates != nil {
		checkDups = *req.CheckDuplicates
	}
	VerifyRecognizedQuestionShiftLeft(opCtx, s.py, &rec)
	simPQs, simMistakes := s.findRecognizedDuplicates(opCtx, actor.ID, rec.NormalizedText, checkDups)

	assets.WriteJSON(w, http.StatusOK, map[string]any{
		"question": map[string]any{
			"title":             rec.Title,
			"no":                rec.No,
			"kind":              rec.Kind,
			"maxScore":          rec.MaxScore,
			"stemLatex":         rec.StemLatex,
			"optionsJson":       rec.OptionsJson,
			"structuredOptions": rec.StructuredOptions,
			"optionLayout":      rec.OptionLayout,
			"parts":             rec.Parts,
			"answerLatex":       rec.AnswerLatex,
			"analysisLatex":     rec.AnalysisLatex,
			"answerSource":      rec.AnswerSource,
			"hasAnswerConflict": rec.AnswerConflict,
			"mathWitnessStatus": normalizeMathWitnessStatus(rec.MathWitnessStatus),
			"mergeDiagnostics":  rec.MergeDiagnostics,
			"knowledgePoints":   rec.KnowledgePoints,
			"figure_bbox":       rec.FigureBBox,
			"figureCaption":     rec.FigureCaption,
			"figureKind":        rec.FigureKind,
			"figureSvg":         rec.FigureSvg,
			"figureTikz":        rec.FigureTikz,
			"figureMode":        rec.FigureMode,
			"diagramSpec":       rec.DiagramSpec,
		},
		"croppedFigure":         croppedFigure,
		"croppedOptionFigures":  croppedOptionFigures,
		"similarPaperQuestions": simPQs,
		"similarMistakes":       simMistakes,
	})
	return nil
}

type recognizedSingleQ struct {
	Title             string
	No                string
	Kind              string
	MaxScore          float64
	StemLatex         string
	OptionsJson       []string
	StructuredOptions []figures.StructuredOption
	OptionLayout      string
	Parts             []figures.QuestionPart
	AnswerLatex       string
	AnalysisLatex     string
	AnswerSource      string
	AnswerConflict    bool
	MathWitnessStatus string
	MergeDiagnostics  []MergeDiagnostic
	KnowledgePoints   []string
	FigureBBox        *[4]float64
	FigureCaption     *string
	FigureKind        string
	FigureSvg         *string
	FigureTikz        *string
	FigureMode        string
	DiagramSpec       map[string]any
	NormalizedText    string
	OptionFigures     []ExtractedOptionFigureMeta
}

func composeSingleQuestionPrompt() string {
	return strings.Join([]string{
		"你是严谨的中学数理拍照识题助手。请高保真识别单张拍照图片中的完整题目，不要省略任何条件、公式或小问。",
		"复合大题请把全部小问完整输出至 parts 数组；图形选择题请在 structuredOptions 中逐项标出各选项的 figure_bbox 与 figureKind。",
		"标注 figureKind（none/geometry/function_plot/chart/circuit/illustration），有配图时精确给出 figure_bbox: [x1,y1,x2,y2]（0-1000 归一化坐标），diagramSpec 统一置 null。",
		"同时给出参考解答 answerLatex、analysisLatex、knowledgePoints 与简短标题 title。",
		"完成后务必调用 submit_result 提交结果。",
	}, "\n")
}

func singleQuestionSchema() map[string]any {
	bboxSchema := map[string]any{
		"type": []string{"array", "null"}, "items": map[string]any{"type": "number"}, "minItems": 4, "maxItems": 4,
	}
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"title":             map[string]any{"type": "string"},
			"no":                map[string]any{"type": "string"},
			"kind":              map[string]any{"type": "string", "enum": []string{"choice", "boolean", "fill", "written"}},
			"maxScore":          map[string]any{"type": "number"},
			"stemLatex":         map[string]any{"type": "string"},
			"optionsJson":       map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"structuredOptions": map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
			"optionLayout":      map[string]any{"type": "string"},
			"parts":             map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
			"answerLatex":       map[string]any{"type": "string"},
			"analysisLatex":     map[string]any{"type": "string"},
			"answerSource":      map[string]any{"type": "string"},
			"knowledgePoints":   map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"figure_bbox":       bboxSchema,
			"figureCaption":     map[string]any{"type": []string{"string", "null"}},
			"figureKind":        map[string]any{"type": "string"},
		},
		"required": []string{"stemLatex"},
	}
}

func validateSingleQuestionRaw(raw any) (any, error) {
	b, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	var rq rawExtractedQuestion
	var extra struct {
		Title string `json:"title"`
	}
	if err := json.Unmarshal(b, &rq); err != nil {
		return nil, err
	}
	_ = json.Unmarshal(b, &extra)
	if strings.TrimSpace(rq.StemLatex) == "" {
		return nil, errors.New("stemLatex 不能为空")
	}
	if strings.TrimSpace(rq.No) == "" {
		rq.No = "1"
	}
	wrapped := map[string]any{"questions": []rawExtractedQuestion{rq}}
	rows, err := decodeExtractedWindowQuestions(wrapped, []agent.PageImage{{Page: 1}}, false)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	row := rows[0]
	discardModelArtwork(&row)
	row.DiagramSpec = nil
	prepareVectorPanels(&row)
	row.protectNestedPanels()
	title := strings.TrimSpace(extra.Title)
	if title == "" {
		if len(row.KnowledgePoints) > 0 {
			title = row.KnowledgePoints[0] + "（第 " + row.No + " 题）"
		} else {
			plain := strings.TrimSpace(strings.ReplaceAll(row.StemLatex, "$", ""))
			if r := []rune(plain); len(r) > 28 {
				plain = string(r[:28])
			}
			if plain != "" {
				title = plain
			} else {
				title = "第 " + row.No + " 题"
			}
		}
	}
	return recognizedSingleQ{
		Title: title, No: row.No, Kind: row.Kind, MaxScore: row.MaxScore,
		StemLatex: row.StemLatex, OptionsJson: row.OptionsJson,
		StructuredOptions: row.StructuredOptions, OptionLayout: row.OptionLayout,
		Parts: row.Parts, AnswerLatex: row.AnswerLatex, AnalysisLatex: row.AnalysisLatex,
		AnswerSource: row.AnswerSource, AnswerConflict: row.AnswerConflict,
		MathWitnessStatus: row.MathWitnessStatus, MergeDiagnostics: row.MergeDiagnostics,
		KnowledgePoints: row.KnowledgePoints,
		FigureBBox:      row.FigureBBox, FigureCaption: row.FigureCaption,
		FigureKind: row.FigureKind, FigureSvg: row.FigureSvg, FigureTikz: row.FigureTikz,
		FigureMode: row.FigureMode, DiagramSpec: row.DiagramSpec,
		NormalizedText: row.NormalizedText, OptionFigures: row.OptionFigures,
	}, nil
}
