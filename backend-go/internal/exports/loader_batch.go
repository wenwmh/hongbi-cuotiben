package exports

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
)

// StudentMistakeBundle groups one student's submission with their ExportDocument.
type StudentMistakeBundle struct {
	SubID string
	Label string
	Doc   *ExportDocument
}

// BatchMistakePackage holds Phase A metadata for GET /api/batches/:id/export-mistakes.zip.
type BatchMistakePackage struct {
	BatchTitle    string
	DoneCount     int
	GeneratedDate string
	Bundles       []StudentMistakeBundle
	SummaryText   string
	Plan          *AssetPlan
}

type questionLossStat struct {
	questionNo string
	wrongCount int
	totalCount int
	tagCounts  map[string]int
}

// LoadBatchMistakePackage loads a batch's done submissions and builds deduplicated
// per-student ExportDocuments + shared AssetPlan (Phase A, before HTTP 200).
func LoadBatchMistakePackage(
	ctx context.Context,
	q *sqlcgen.Queries,
	store AssetStore,
	actor Actor,
	batchID string,
	now time.Time,
) (*BatchMistakePackage, error) {
	return LoadBatchMistakePackageWithLimit(ctx, q, store, actor, batchID, now, MaxBundleBytes)
}

// LoadBatchMistakePackageWithLimit is LoadBatchMistakePackage with an explicit bundle budget ceiling.
func LoadBatchMistakePackageWithLimit(
	ctx context.Context,
	q *sqlcgen.Queries,
	store AssetStore,
	actor Actor,
	batchID string,
	now time.Time,
	maxBundleBytes int64,
) (*BatchMistakePackage, error) {
	batch, err := q.GetBatchByID(ctx, batchID)
	if err != nil {
		return nil, err
	}
	if err := checkOwner(actor, batch.OwnerID); err != nil {
		return nil, err
	}

	doneSubs, err := q.ListDoneSubmissionsByBatchID(ctx, batch.ID)
	if err != nil {
		return nil, err
	}
	if len(doneSubs) == 0 {
		return nil, errConflict("当前批次尚无可导出的失分错题")
	}

	subIDs := make([]string, len(doneSubs))
	for i, s := range doneSubs {
		subIDs[i] = s.ID
	}
	allQRs, err := q.ListQuestionResultsBySubmissionIDs(ctx, subIDs)
	if err != nil {
		return nil, err
	}
	qrsBySub := make(map[string][]sqlcgen.ListQuestionResultsBySubmissionIDsRow, len(doneSubs))
	var allQRIDs, allQIDs []string
	for _, r := range allQRs {
		qrsBySub[r.SubmissionID] = append(qrsBySub[r.SubmissionID], r)
		allQRIDs = append(allQRIDs, r.ID)
		if r.QuestionID != nil && *r.QuestionID != "" {
			allQIDs = append(allQIDs, *r.QuestionID)
		}
	}

	pqByID := make(map[string]*sqlcgen.ListPaperQuestionsByIDsRow)
	hasFormalPaper := false
	if batch.PaperID != nil && *batch.PaperID != "" {
		paper, pErr := q.GetPaperByID(ctx, *batch.PaperID)
		if pErr != nil && !db.IsNotFound(pErr) {
			return nil, pErr
		}
		if pErr == nil {
			hasFormalPaper = !isAutoDraftPaperRow(paper.SourceKind, paper.SourceFiles)
		}
		pqs, pqErr := q.ListPaperQuestionsByPaperID(ctx, *batch.PaperID)
		if pqErr != nil {
			return nil, pqErr
		}
		for _, pq := range pqs {
			row := sqlcgen.ListPaperQuestionsByIDsRow(pq)
			pqByID[row.ID] = &row
			if row.QuestionID != "" {
				allQIDs = append(allQIDs, row.QuestionID)
			}
		}
	}

	mistakeByQR := make(map[string]sqlcgen.ListMistakesByOwnerAndResultOrQuestionIDsRow)
	mistakeByQID := make(map[string]sqlcgen.ListMistakesByOwnerAndResultOrQuestionIDsRow)
	histIDMap := make(map[string]historicalIDState)
	if len(allQRIDs) > 0 || len(allQIDs) > 0 {
		ms, mErr := q.ListMistakesByOwnerAndResultOrQuestionIDs(ctx, sqlcgen.ListMistakesByOwnerAndResultOrQuestionIDsParams{
			OwnerID: batch.OwnerID,
			Column2: uniqueStrings(allQRIDs),
			Column3: uniqueStrings(allQIDs),
		})
		if mErr != nil {
			return nil, mErr
		}
		links := make([]historicalMistakeLink, 0, len(ms))
		for _, m := range ms {
			links = append(links, historicalMistakeLink{
				QuestionResultID: ptrStr(m.QuestionResultID),
				QuestionID:       ptrStr(m.QuestionID),
			})
			if m.QuestionID != nil && *m.QuestionID != "" {
				allQIDs = append(allQIDs, *m.QuestionID)
				if _, exists := mistakeByQID[*m.QuestionID]; !exists {
					mistakeByQID[*m.QuestionID] = m
				}
			}
			if m.QuestionResultID != nil && *m.QuestionResultID != "" {
				if _, exists := mistakeByQR[*m.QuestionResultID]; !exists {
					mistakeByQR[*m.QuestionResultID] = m
				}
			}
			for _, hid := range DecodeJSON[[]string](m.HistoryResultIds) {
				if _, exists := mistakeByQR[hid]; !exists {
					mistakeByQR[hid] = m
				}
			}
		}
		histIDMap = buildHistoricalResultIDMap(links)
	}

	poolByID := make(map[string]*sqlcgen.ListQuestionsByIDsRow)
	if len(allQIDs) > 0 {
		qs, qErr := q.ListQuestionsByIDs(ctx, uniqueStrings(allQIDs))
		if qErr != nil {
			return nil, qErr
		}
		for i := range qs {
			if qs[i].OwnerID == batch.OwnerID {
				poolByID[qs[i].ID] = &qs[i]
			}
		}
	}

	dqByNo := make(map[string]*DraftStandardQuestion)
	ds := DecodeJSON[DraftStandard](batch.DraftStandard)
	for i := range ds.Questions {
		dqByNo[NormalizeQuestionNo(ds.Questions[i].No)] = &ds.Questions[i]
	}

	generatedDate := now.UTC().Format("2006-01-02")
	lossMap := make(map[string]*questionLossStat)
	plan := NewAssetPlan()
	if maxBundleBytes > 0 {
		plan.MaxBytes = maxBundleBytes
	}
	var bundles []StudentMistakeBundle
	totalLost := 0

	for _, sub := range doneSubs {
		if len(DecodeJSON[[]any](sub.GradingAnomalies)) > 0 {
			continue
		}
		results := qrsBySub[sub.ID]
		var lostItems []ExportQuestion
		hasUnsettled := sub.NeedsReviewCount > 0
		for _, r := range results {
			if !isSettledExportResult(r.Status, r.Verdict, r.QuestionNo, r.Score, r.ReviewHold, r.Recheck) {
				hasUnsettled = true
				continue
			}
			normNo := NormalizeQuestionNo(r.QuestionNo)
			stat := lossMap[normNo]
			if stat == nil {
				stat = &questionLossStat{questionNo: r.QuestionNo, tagCounts: make(map[string]int)}
				lossMap[normNo] = stat
			}
			stat.totalCount++
			if !isConfirmedWrongExportResult(r.Status, r.Verdict, r.QuestionNo, r.Score, r.MaxScore, r.ReviewHold, r.Recheck) {
				continue
			}
			stat.wrongCount++
			if r.ErrorTag != nil && *r.ErrorTag != "" {
				stat.tagCounts[*r.ErrorTag]++
			}

			qrQID := ptrStr(r.QuestionID)
			slotCleared := false
			if qrQID == "" {
				if hs, ok := histIDMap[r.ID]; ok {
					if hs.Conflict {
						slotCleared = true
					} else {
						qrQID = hs.QuestionID
					}
				}
			}
			slotID := ""
			if !slotCleared {
				slotID = firstNonEmpty(ptrStr(r.PaperQuestionID), ptrStr(r.PaperItemID))
			}
			slot := pqByID[slotID]
			stored, hasStored := mistakeByQR[r.ID]
			storedQID := ""
			if hasStored && !slotCleared {
				storedQID = ptrStr(stored.QuestionID)
			}
			slotQID := ""
			if slot != nil {
				slotQID = slot.QuestionID
			}
			resolvedQID := firstNonEmpty(qrQID, storedQID, slotQID)
			safePQ := matchingPaperSlot(resolvedQID, slot)
			safePool := poolByID[resolvedQID]
			var dq *DraftStandardQuestion
			if !hasFormalPaper && !slotCleared && ((resolvedQID == "" && slotID == "") || safePQ != nil) {
				dq = dqByNo[normNo]
			}

			mStem, mAna, mSVG, mImgKey, mMode := "", "", "", "", "auto"
			if !slotCleared && hasStored && (resolvedQID == "" || ptrStr(stored.QuestionID) == resolvedQID) {
				mStem, mAna, mSVG, mImgKey, mMode = stored.StemLatex, stored.AnalysisLatex, ptrStr(stored.FigureSvg), ptrStr(stored.FigureImageKey), stored.FigureMode
			} else if !slotCleared && resolvedQID != "" {
				if lm, ok := mistakeByQID[resolvedQID]; ok {
					mStem, mAna, mSVG, mImgKey, mMode = lm.StemLatex, lm.AnalysisLatex, ptrStr(lm.FigureSvg), ptrStr(lm.FigureImageKey), lm.FigureMode
				}
			}
			fallbackStem := firstNonEmpty(mStem, ptrStr(r.WrongExcerptLatex))
			eq := buildQuestionFromSources(
				fmt.Sprintf("sub:%s:qr:%s", sub.ID, r.ID), r.QuestionNo, r.OrderIndex,
				safePQ, safePool, fallbackStem, mAna, mSVG, mImgKey, mMode,
				dq, r.MaxScore, true, true, false,
			)
			eq.StudentRecord = &StudentWrongRecord{
				Page:               r.Page,
				Verdict:            r.Verdict,
				Score:              r.Score,
				MaxScore:           r.MaxScore,
				ErrorTag:           ptrStr(r.ErrorTag),
				StudentAnswerLatex: strings.TrimSpace(r.StudentAnswerLatex),
				StudentSteps:       DecodeJSON[[]string](r.StudentSteps),
				Comment:            strings.TrimSpace(r.Comment),
				StepScores:         DecodeJSON[[]StepScore](r.StepScores),
			}
			draftConfirmed := ds.Status == "ready" && dq != nil && dq.TeacherConfirmed && !hasUnresolvedExportAnalysisTextWarning(dq.AnalysisLatex)
			unverifiedAI := isUnverifiedExportPaperSlot(safePQ) ||
				isUnverifiedExportPoolQuestion(safePool) ||
				(safePQ == nil && safePool == nil && ((dq != nil && !draftConfirmed) || (dq == nil && isNonNullJSON(batch.DraftStandard)))) ||
				(dq != nil && !hasFormalPaper && !draftConfirmed && (safePQ == nil || safePQ.PoolStatus != "verified") && (safePool == nil || safePool.PoolStatus != "verified")) ||
				(dq != nil && hasUnresolvedExportAnalysisTextWarning(dq.AnalysisLatex)) ||
				hasUnresolvedExportAnalysisTextWarning(mAna)
			if unverifiedAI || hasUnresolvedExportAnalysisTextWarning(eq.AnalysisLatex) || hasUnresolvedExportPartsWarning(eq.Parts) {
				stripUnverifiedStudentAnswers(&eq)
			}
			lostItems = append(lostItems, eq)
		}
		if len(lostItems) == 0 {
			continue
		}
		totalLost += len(lostItems)
		scoreSummary := "待核定"
		if !hasUnsettled && sub.TotalScore != nil && sub.MaxScore != nil {
			scoreSummary = fmt.Sprintf("%s / %s 分", FormatNumberCompact(*sub.TotalScore), FormatNumberCompact(*sub.MaxScore))
		}
		doc := &ExportDocument{
			Title:         sub.Label + " · 个人错题巩固卷",
			Subtitle:      fmt.Sprintf("来源批次：%s · 导出日期：%s", batch.Title, generatedDate),
			GeneratedDate: generatedDate,
			HeaderMeta: []HeaderMetaItem{
				{Label: "原卷得分", Value: scoreSummary},
				{Label: "错题数", Value: fmt.Sprintf("%d 题", len(lostItems))},
			},
			Questions: lostItems,
		}
		if err := plan.PlanDocumentAssets(ctx, store, nil, doc, false); err != nil {
			return nil, err
		}
		if plan.TotalEstBytes+plan.TotalInlineHTMLBytes >= plan.maxBytes() {
			return nil, ErrBundleBudgetExceeded
		}
		bundles = append(bundles, StudentMistakeBundle{
			SubID: sub.ID,
			Label: sub.Label,
			Doc:   doc,
		})
	}

	if len(bundles) == 0 {
		return nil, errConflict("当前批次尚无可导出的失分错题")
	}

	summaryText := buildBatchSummaryText(batch.Title, generatedDate, len(doneSubs), len(bundles), totalLost, lossMap, plan)
	return &BatchMistakePackage{
		BatchTitle:    batch.Title,
		DoneCount:     len(doneSubs),
		GeneratedDate: generatedDate,
		Bundles:       bundles,
		SummaryText:   summaryText,
		Plan:          plan,
	}, nil
}

func buildBatchSummaryText(
	batchTitle, generatedDate string,
	doneCount, bundleCount, totalLost int,
	lossMap map[string]*questionLossStat,
	plan *AssetPlan,
) string {
	var stats []*questionLossStat
	for _, st := range lossMap {
		if st.wrongCount > 0 {
			stats = append(stats, st)
		}
	}
	sort.Slice(stats, func(i, j int) bool {
		ri := float64(stats[i].wrongCount) / math.Max(1, float64(stats[i].totalCount))
		rj := float64(stats[j].wrongCount) / math.Max(1, float64(stats[j].totalCount))
		if ri != rj {
			return ri > rj
		}
		if stats[i].wrongCount != stats[j].wrongCount {
			return stats[i].wrongCount > stats[j].wrongCount
		}
		return NaturalQuestionCompare(stats[i].questionNo, stats[j].questionNo) < 0
	})
	if len(stats) > 5 {
		stats = stats[:5]
	}

	figSummary := "配套题目配图：本次导出错题共包含 0 处配图"
	if len(plan.Assets) > 0 {
		figSummary = fmt.Sprintf("配套题目配图：导出共包含 %d 处高清原图/矢量配图（去重保存 %d 份至 figures/ 目录：高清原图 %d 份、矢量 SVG %d 份）",
			plan.FigureInstanceCount, len(plan.Assets), plan.UniqueImageCount, plan.UniqueSVGCount)
	}
	lines := []string{
		batchTitle + " · 全班个人错题巩固卷汇总说明",
		"================================================",
		"导出日期：" + generatedDate,
		fmt.Sprintf("已完成批改人数：%d 人", doneCount),
		fmt.Sprintf("生成错题卷人数：%d 人（共收录 %d 道次失分错题）", bundleCount, totalLost),
		figSummary,
		"",
		"全班最高频失分 Top 5 题：",
	}
	if len(stats) == 0 {
		lines = append(lines, "  暂无失分题目")
	} else {
		for idx, st := range stats {
			pct := int(math.Round(float64(st.wrongCount) / math.Max(1, float64(st.totalCount)) * 100))
			topTag, topCnt := "", 0
			for tag, c := range st.tagCounts {
				if c > topCnt {
					topTag, topCnt = tag, c
				}
			}
			tagNote := ""
			if lbl := errorTagLabel[topTag]; lbl != "" {
				tagNote = fmt.Sprintf("，高频错因：%s（%d人次）", lbl, topCnt)
			}
			lines = append(lines, fmt.Sprintf("  %d. 第 %s 题：失分 %d/%d 人（%d%%）%s",
				idx+1, st.questionNo, st.wrongCount, st.totalCount, pct, tagNote))
		}
	}
	lines = append(lines,
		"",
		"文件使用说明：",
		"- *_错题巩固卷.html：自包含离线排版文件（高清原图与矢量配图均已内嵌，零外部依赖），可直接单文件转发微信或双击用浏览器打开，点击右上角「打印 / 另存为 A4 PDF」下发学生。",
		"- *_错题巩固卷.md：Markdown 版本，配套原图保存在 figures/ 目录，便于导入笔记或二次编辑整理。",
	)
	if len(plan.Assets) > 0 {
		lines = append(lines, fmt.Sprintf("- figures/：全班共享的去重配图目录（共 %d 份高清原图/矢量配图），供 Markdown 版本引用。", len(plan.Assets)))
	}
	lines = append(lines, "")
	return strings.Join(lines, "\r\n")
}
