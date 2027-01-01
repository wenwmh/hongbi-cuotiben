package grader

import (
	"context"
	"net/http"
	"strings"
)

type mistakesSearchReq struct {
	Q         string  `json:"q"`
	Mode      string  `json:"mode"`
	Limit     *int    `json:"limit"`
	TopicID   *string `json:"topicId"`
	ClassID   *string `json:"classId"`
	StudentID *string `json:"studentId"`
	Favorite  *bool   `json:"favorite"`
	Mastered  *bool   `json:"mastered"`
}

type mistakeImageSearchReq struct {
	ImageData string  `json:"imageData"`
	ImageMime string  `json:"imageMime"`
	Limit     *int    `json:"limit"`
	TopicID   *string `json:"topicId"`
	ClassID   *string `json:"classId"`
	StudentID *string `json:"studentId"`
	Favorite  *bool   `json:"favorite"`
}

type imageSearchResp struct {
	ExtractedQuery   string `json:"extractedQuery"`
	ExtractedSummary string `json:"extractedSummary"`
	Items            any    `json:"items"`
}

// Route #3: POST /api/mistakes/search
func (s *Service) handleMistakesSearch(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req mistakesSearchReq
	if err := s.bridge.DecodeStrictJSON(w, r, 1<<20, &req); err != nil {
		return err
	}
	qStr := strings.TrimSpace(req.Q)
	if qStr == "" || len([]rune(qStr)) > 4000 {
		return errBadRequest("数据校验失败")
	}
	if req.Mode != "keyword" && req.Mode != "hybrid" && req.Mode != "rerank" {
		return errBadRequest("数据校验失败")
	}
	limit := 20
	if req.Limit != nil {
		if *req.Limit < 1 || *req.Limit > 100 {
			return errBadRequest("数据校验失败")
		}
		limit = *req.Limit
	}
	var classID, studentID, topicID string
	if req.ClassID != nil && *req.ClassID != "" {
		if classID, err = validateIDParam(*req.ClassID); err != nil {
			return err
		}
	}
	if req.StudentID != nil && *req.StudentID != "" {
		if studentID, err = validateIDParam(*req.StudentID); err != nil {
			return err
		}
	}
	if req.TopicID != nil && *req.TopicID != "" {
		if topicID, err = validateIDParam(*req.TopicID); err != nil {
			return err
		}
	}
	targetOwnerID, err := s.resolveTargetOwnerID(r.Context(), actor, classID)
	if err != nil {
		return err
	}

	opCtx, cancel := context.WithTimeout(r.Context(), s.searchTimeout)
	defer cancel()
	scored, err := s.searchMistakesScored(opCtx, actor.ID, false, MistakeSearchFilter{
		OwnerID:   targetOwnerID,
		TopicID:   topicID,
		ClassID:   classID,
		StudentID: studentID,
		Favorite:  req.Favorite,
		Mastered:  req.Mastered,
	}, qStr, req.Mode, limit)
	if err != nil {
		return s.mapAIError(r.Context(), opCtx, err, "错题搜索超时，请重试")
	}

	rows := make([]mistakeDBRow, 0, len(scored))
	metaMap := make(map[string]*MistakeMatchMeta, len(scored))
	for i := range scored {
		rows = append(rows, scored[i].row)
		m := scored[i].matchMeta
		metaMap[scored[i].row.ID] = &m
	}
	enriched, err := s.attachTeacherSources(r.Context(), rows, metaMap)
	if err != nil {
		return err
	}
	filtered := filterTeacherMistakesByClassStudent(enriched, classID, studentID)
	if len(filtered) > limit {
		filtered = filtered[:limit]
	}
	s.bridge.WriteJSON(w, http.StatusOK, filtered)
	return nil
}

// Route #4: POST /api/mistakes/search-by-image
func (s *Service) handleMistakesSearchByImage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var req mistakeImageSearchReq
	if err := s.bridge.DecodeStrictJSON(w, r, ImageJSONBodyLimit, &req); err != nil {
		return err
	}
	limit, classID, studentID, topicID, err := validateImageSearchReq(req)
	if err != nil {
		return err
	}
	targetOwnerID, err := s.resolveTargetOwnerID(r.Context(), actor, classID)
	if err != nil {
		return err
	}

	opCtx, cancel := context.WithTimeout(r.Context(), s.searchTimeout)
	defer cancel()
	qText, summary, scored, err := s.searchMistakesByImageCore(opCtx, actor.ID, targetOwnerID, false, MistakeSearchFilter{
		TopicID: topicID, ClassID: classID, StudentID: studentID, Favorite: req.Favorite,
	}, req.ImageData, limit, true)
	if err != nil {
		return s.mapAIError(r.Context(), opCtx, err, "拍照识别超时，请重试")
	}

	rows := make([]mistakeDBRow, 0, len(scored))
	metaMap := make(map[string]*MistakeMatchMeta, len(scored))
	for i := range scored {
		rows = append(rows, scored[i].row)
		m := scored[i].matchMeta
		metaMap[scored[i].row.ID] = &m
	}
	enriched, err := s.attachTeacherSources(r.Context(), rows, metaMap)
	if err != nil {
		return err
	}
	items := filterTeacherMistakesByClassStudent(enriched, classID, studentID)
	s.bridge.WriteJSON(w, http.StatusOK, imageSearchResp{
		ExtractedQuery: qText, ExtractedSummary: summary, Items: items,
	})
	return nil
}

// Route #9: POST /api/student/mistakes/search-by-image
func (s *Service) handleStudentMistakesSearchByImage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireStudent(r)
	if err != nil {
		return err
	}
	var req mistakeImageSearchReq
	if err := s.bridge.DecodeStrictJSON(w, r, ImageJSONBodyLimit, &req); err != nil {
		return err
	}
	limit, _, _, _, err := validateImageSearchReq(req)
	if err != nil {
		return err
	}

	opCtx, cancel := context.WithTimeout(r.Context(), s.searchTimeout)
	defer cancel()
	// Strict student isolation: always force owner_id = actor.ID and resolve class teacher or shared provider.
	qText, summary, scored, err := s.searchMistakesByImageCore(opCtx, actor.ID, actor.ID, true, MistakeSearchFilter{
		OwnerID:  actor.ID,
		Favorite: req.Favorite,
	}, req.ImageData, limit, true)
	if err != nil {
		return s.mapAIError(r.Context(), opCtx, err, "拍照识别超时，请重试")
	}

	rows := make([]mistakeDBRow, 0, len(scored))
	metaMap := make(map[string]*MistakeMatchMeta, len(scored))
	for i := range scored {
		// Strict student visibility filter matching readStudentMistake:
		// never leak unpublished batches or unreturned assignment mistakes!
		visRow, verr := s.readStudentMistake(r.Context(), actor.ID, scored[i].row.ID)
		if verr != nil {
			continue
		}
		rows = append(rows, visRow)
		m := scored[i].matchMeta
		metaMap[visRow.ID] = &m
	}
	items, err := s.enrichStudentMistakes(r.Context(), actor.ID, rows, metaMap)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, imageSearchResp{
		ExtractedQuery: qText, ExtractedSummary: summary, Items: items,
	})
	return nil
}

func validateImageSearchReq(req mistakeImageSearchReq) (int, string, string, string, error) {
	if strings.TrimSpace(req.ImageData) == "" {
		return 0, "", "", "", errBadRequest("数据校验失败")
	}
	if req.ImageMime != "image/jpeg" && req.ImageMime != "image/png" && req.ImageMime != "image/webp" {
		return 0, "", "", "", errBadRequest("图片文件格式无效，仅支持 JPEG / PNG / WebP")
	}
	limit := 20
	if req.Limit != nil {
		if *req.Limit < 1 || *req.Limit > 40 {
			return 0, "", "", "", errBadRequest("数据校验失败")
		}
		limit = *req.Limit
	}
	var classID, studentID, topicID string
	var err error
	if req.ClassID != nil && *req.ClassID != "" {
		if classID, err = validateIDParam(*req.ClassID); err != nil {
			return 0, "", "", "", err
		}
	}
	if req.StudentID != nil && *req.StudentID != "" {
		if studentID, err = validateIDParam(*req.StudentID); err != nil {
			return 0, "", "", "", err
		}
	}
	if req.TopicID != nil && *req.TopicID != "" {
		if topicID, err = validateIDParam(*req.TopicID); err != nil {
			return 0, "", "", "", err
		}
	}
	return limit, classID, studentID, topicID, nil
}

func filterTeacherMistakesByClassStudent(items []MistakeView, classID, studentID string) []MistakeView {
	if classID == "" && studentID == "" {
		return items
	}
	out := make([]MistakeView, 0, len(items))
	for _, it := range items {
		if classID != "" && (it.Source == nil || derefStr(it.Source.ClassID) != classID) {
			continue
		}
		if studentID != "" && (it.Source == nil || derefStr(it.Source.StudentID) != studentID) {
			continue
		}
		out = append(out, it)
	}
	return out
}
