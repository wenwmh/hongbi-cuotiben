package mistakes

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

var (
	reStemLatexCmd = regexp.MustCompile(`\\(?:left|right|displaystyle|textstyle)\b`)
	reStemPunct    = regexp.MustCompile(`[\s\x{3000}，。、；：！？,.;:!?（）()【】\[\]{}“”"'` + "`" + `~·\-—_]+`)
)

func normalizeStemFingerprint(stem string) string {
	s := strings.ReplaceAll(stem, "$", "")
	s = reStemLatexCmd.ReplaceAllString(s, "")
	s = reStemPunct.ReplaceAllString(s, "")
	return strings.ToLower(s)
}

type unboundOverviewRow struct {
	ID              string  `json:"id"`
	PaperQuestionID *string `json:"paperQuestionId"`
	StemLatex       string  `json:"stemLatex"`
	Source          *struct {
		BatchID      *string `json:"batchId"`
		QuestionNo   string  `json:"questionNo"`
		SubmissionID string  `json:"submissionId"`
		StudentID    *string `json:"studentId"`
	} `json:"source"`
}

func mistakeClusterKey(row unboundOverviewRow) string {
	if row.PaperQuestionID != nil && *row.PaperQuestionID != "" {
		return "pq:" + *row.PaperQuestionID
	}
	if row.Source != nil && row.Source.BatchID != nil && *row.Source.BatchID != "" && row.Source.QuestionNo != "" {
		if normNo := qno.CanonicalSlotNo(row.Source.QuestionNo); normNo != "" {
			return "bq:" + *row.Source.BatchID + ":" + normNo
		}
	}
	fp := normalizeStemFingerprint(row.StemLatex)
	rs := []rune(fp)
	if len(rs) >= 8 {
		if len(rs) > 120 {
			rs = rs[:120]
		}
		return "stem:" + string(rs)
	}
	return "id:" + row.ID
}

func (s *Service) handleOverview(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	classID := strings.TrimSpace(r.URL.Query().Get("classId"))
	if classID != "" {
		if _, err := validateID(classID); err != nil {
			return err
		}
	}
	ownerID, err := s.resolveTargetOwnerID(r.Context(), actor, classID)
	if err != nil {
		return err
	}
	row, err := s.q.GetMistakeOverview(r.Context(), sqlcgen.GetMistakeOverviewParams{
		OwnerID: ownerID,
		Column2: classID,
	})
	if err != nil {
		return err
	}
	students := []OverviewStudentOption{}
	_ = json.Unmarshal(row.StudentsJson, &students)
	if students == nil {
		students = []OverviewStudentOption{}
	}
	var unbound []unboundOverviewRow
	_ = json.Unmarshal(row.UnboundJson, &unbound)

	type grp struct {
		count    int
		students map[string]struct{}
	}
	groups := make(map[string]*grp)
	for _, u := range unbound {
		k := mistakeClusterKey(u)
		g := groups[k]
		if g == nil {
			g = &grp{students: make(map[string]struct{})}
			groups[k] = g
		}
		g.count++
		if u.Source != nil {
			sid := derefStr(u.Source.StudentID)
			if sid == "" {
				sid = u.Source.SubmissionID
			}
			if sid != "" {
				g.students[sid] = struct{}{}
			}
		}
	}
	highFreq := int(row.HighFrequency)
	for _, g := range groups {
		sz := len(g.students)
		if sz == 0 {
			sz = g.count
		}
		if sz >= 2 {
			highFreq++
		}
	}
	s.bridge.WriteJSON(w, http.StatusOK, MistakeOverviewResponse{
		Total:         int(row.Total) + len(groups),
		HighFrequency: highFreq,
		Students:      students,
	})
	return nil
}

func parseOptBoolQuery(raw string) (set bool, val bool, err error) {
	t := strings.TrimSpace(raw)
	if t == "" {
		return false, false, nil
	}
	switch strings.ToLower(t) {
	case "true", "1":
		return true, true, nil
	case "false", "0":
		return true, false, nil
	default:
		return false, false, errBadRequest("数据校验失败")
	}
}

func (s *Service) handleListMistakes(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	qv := r.URL.Query()
	topicID := strings.TrimSpace(qv.Get("topicId"))
	classID := strings.TrimSpace(qv.Get("classId"))
	studentID := strings.TrimSpace(qv.Get("studentId"))
	for _, idVal := range []string{topicID, classID, studentID} {
		if idVal != "" {
			if _, err := validateID(idVal); err != nil {
				return err
			}
		}
	}
	hasFav, favVal, err := parseOptBoolQuery(qv.Get("favorite"))
	if err != nil {
		return err
	}
	hasMast, mastVal, err := parseOptBoolQuery(qv.Get("mastered"))
	if err != nil {
		return err
	}
	rawQ := qv.Get("q")
	if len([]rune(rawQ)) > 4000 {
		return errBadRequest("数据校验失败")
	}
	ownerID, err := s.resolveTargetOwnerID(r.Context(), actor, classID)
	if err != nil {
		return err
	}

	cleanedQ := papers.NormalizeLatexForSearch(rawQ, nil)
	if cleanedQ != "" {
		rows, metaMap, err := s.keywordSearchMistakes(r.Context(), ownerID, topicID, classID, studentID, hasFav, favVal, hasMast, mastVal, strings.TrimSpace(rawQ), cleanedQ, 200)
		if err != nil {
			return err
		}
		views, err := s.attachSources(r.Context(), rows, metaMap)
		if err != nil {
			return err
		}
		s.bridge.WriteJSON(w, http.StatusOK, filterByClassAndStudent(views, classID, studentID))
		return nil
	}

	dbRows, err := s.q.BrowseMistakes(r.Context(), sqlcgen.BrowseMistakesParams{
		OwnerID:  ownerID,
		Column2:  hasFav,
		Favorite: favVal,
		Column4:  hasMast,
		Mastered: mastVal,
		Column6:  topicID,
		Column7:  classID,
		Column8:  studentID,
	})
	if err != nil {
		return err
	}
	rows := make([]mistakeRow, len(dbRows))
	for i, r := range dbRows {
		rows[i] = mistakeRow(r)
	}
	views, err := s.attachSources(r.Context(), rows, nil)
	if err != nil {
		return err
	}
	s.bridge.WriteJSON(w, http.StatusOK, filterByClassAndStudent(views, classID, studentID))
	return nil
}

func filterByClassAndStudent(items []MistakeView, classID, studentID string) []MistakeView {
	if classID == "" && studentID == "" {
		return items
	}
	out := make([]MistakeView, 0, len(items))
	for _, it := range items {
		if it.Source == nil {
			continue
		}
		if classID != "" && derefStr(it.Source.ClassID) != classID {
			continue
		}
		if studentID != "" && derefStr(it.Source.StudentID) != studentID {
			continue
		}
		out = append(out, it)
	}
	return out
}
