package grading

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

func sortedStrings(in []string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

func checkResultWriteAllowedTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	liveBatch sqlcgen.Batch,
	subID, pubMsg, retMsg string,
) error {
	online, err := isBatchOnlineTx(ctx, tx, liveBatch.ID)
	if err != nil {
		return err
	}
	if online {
		returned, err := isSubmissionReturnedTx(ctx, qtx, subID)
		if err != nil {
			return err
		}
		if returned {
			return errConflict(retMsg)
		}
		return nil
	}
	if liveBatch.Published {
		return errConflict(pubMsg)
	}
	return nil
}

func validateCreateResultReq(req *createResultReq) (targetSlotID string, pageNum int, maxScore float64, err error) {
	req.QuestionNo = strings.TrimSpace(req.QuestionNo)
	if req.QuestionNo == "" || len([]rune(req.QuestionNo)) > 64 || !noNul(req.QuestionNo) {
		return "", 0, 0, errBadRequest("数据校验失败")
	}
	if qno.IsPlaceholderQuestionNo(req.QuestionNo) {
		return "", 0, 0, errBadRequest("请填写具体有效的题号")
	}
	if req.PaperQuestionID != nil && strings.TrimSpace(*req.PaperQuestionID) != "" {
		validSlot, vErr := validateID(strings.TrimSpace(*req.PaperQuestionID))
		if vErr != nil {
			return "", 0, 0, vErr
		}
		targetSlotID = validSlot
	}
	pageNum = 1
	if req.Page != nil {
		pageNum = *req.Page
	}
	if pageNum < 1 || pageNum > 200 {
		return "", 0, 0, errBadRequest("数据校验失败")
	}
	if req.AnchorY != nil && (*req.AnchorY < 0 || *req.AnchorY > 1000) {
		return "", 0, 0, errBadRequest("数据校验失败")
	}
	maxScore = 5.0
	if req.MaxScore != nil {
		maxScore = *req.MaxScore
	}
	if !isValidScore(maxScore) {
		return "", 0, 0, errBadRequest("数据校验失败")
	}
	if req.Score != nil && !isValidScore(*req.Score) {
		return "", 0, 0, errBadRequest("数据校验失败")
	}
	if req.Verdict != nil && !allowedVerdicts[*req.Verdict] {
		return "", 0, 0, errBadRequest("数据校验失败")
	}
	if req.StudentAnswerLatex != nil && (!noNul(*req.StudentAnswerLatex) || len([]rune(*req.StudentAnswerLatex)) > 100000) {
		return "", 0, 0, errBadRequest("数据校验失败")
	}
	if req.Comment != nil && (!noNul(*req.Comment) || len([]rune(*req.Comment)) > 100000) {
		return "", 0, 0, errBadRequest("数据校验失败")
	}
	return targetSlotID, pageNum, maxScore, nil
}

func validatePatchQuestionNoTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	liveBatch sqlcgen.Batch,
	subID string,
	live sqlcgen.QuestionResult,
	newQuestionNo string,
) error {
	if newQuestionNo == live.QuestionNo {
		return nil
	}
	hasFormalPaper := false
	var pqs []sqlcgen.ListPaperQuestionsByPaperIDRow
	if liveBatch.PaperID != nil && *liveBatch.PaperID != "" {
		if p, pErr := qtx.GetPaperByID(ctx, *liveBatch.PaperID); pErr == nil && !isAutoDraftPaper(&p) {
			hasFormalPaper = true
			pqs, _ = qtx.ListPaperQuestionsByPaperID(ctx, *liveBatch.PaperID)
		}
	}
	hasFormalSlot := hasFormalPaper && (live.PaperQuestionID != nil || live.PaperItemID != nil)
	if hasFormalSlot {
		return errConflict("已绑定正式试卷槽位的题目不支持修改题号")
	}
	rows, err := qtx.ListQuestionResultsBySubmissionID(ctx, subID)
	if err != nil {
		return err
	}
	pqByID, pqsByNo := buildSlotLookup(pqs)
	pqNoByID := make(map[string]string, len(pqs))
	for _, pq := range pqs {
		pqNoByID[pq.ID] = pq.No
	}
	_, countByNo := buildOtherSlotUsage(rows, map[string]bool{live.ID: true}, pqByID, pqNoByID)
	nk := normalizeQuestionNo(newQuestionNo)
	if slots := pqsByNo[nk]; len(slots) > 1 {
		if countByNo[nk] >= len(slots) {
			return errBadRequest(fmt.Sprintf("修正后的题号「%s」超出试卷该题号槽位数或与现有题号重复", newQuestionNo))
		}
		return nil
	}
	if countByNo[nk] > 0 {
		return errBadRequest(fmt.Sprintf("修正后的题号「%s」与现有题号重复", newQuestionNo))
	}
	return nil
}
