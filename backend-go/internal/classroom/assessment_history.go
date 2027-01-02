package classroom

import (
	"context"
	"errors"
	"net/url"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

type parsedHistoryScope struct {
	history.Filter
	subSources []string
}

func parseMultiSourceParam(rawValues []string) (string, []string, error) {
	if len(rawValues) == 0 {
		return "", nil, nil
	}
	allBlank := true
	for _, v := range rawValues {
		if strings.TrimSpace(v) != "" || strings.Contains(v, ",") {
			allBlank = false
			break
		}
	}
	if allBlank {
		return "", nil, nil
	}
	var hasAll, hasHW, hasET, hasExam bool
	for _, raw := range rawValues {
		for _, seg := range strings.Split(raw, ",") {
			tok := strings.TrimSpace(seg)
			switch tok {
			case "all":
				hasAll = true
			case "daily":
				hasHW, hasET = true, true
			case "homework":
				hasHW = true
			case "exit_ticket":
				hasET = true
			case "exam":
				hasExam = true
			default:
				return "", nil, errors.New("无效的测评来源")
			}
		}
	}
	if hasAll {
		return "all", nil, nil
	}
	switch {
	case hasHW && hasET && hasExam:
		return "daily", []string{"daily", "exam"}, nil
	case hasHW && hasET:
		return "daily", nil, nil
	case hasHW && hasExam:
		return "homework", []string{"homework", "exam"}, nil
	case hasET && hasExam:
		return "exit_ticket", []string{"exit_ticket", "exam"}, nil
	case hasHW:
		return "homework", nil, nil
	case hasET:
		return "exit_ticket", nil, nil
	case hasExam:
		return "exam", nil, nil
	default:
		return "", nil, errors.New("无效的测评来源")
	}
}

func (s *Service) historyScope(q url.Values) (parsedHistoryScope, error) {
	f := history.FromQuery(q)
	primary, subs, err := parseMultiSourceParam(q["source"])
	if err != nil {
		return parsedHistoryScope{}, errBadRequest(err.Error())
	}
	f.Source = primary
	if err := f.Validate(s.now()); err != nil {
		return parsedHistoryScope{}, errBadRequest(err.Error())
	}
	return parsedHistoryScope{Filter: f, subSources: subs}, nil
}

func (s *Service) loadMergedAttempts(
	ctx context.Context,
	scope parsedHistoryScope,
	loadOne func(f history.Filter) (map[string][]history.Attempt, error),
) (map[string][]history.Attempt, error) {
	if len(scope.subSources) <= 1 {
		return loadOne(scope.Filter)
	}
	merged := make(map[string][]history.Attempt)
	seen := make(map[string]map[string]bool)
	batchSet := make(map[string]bool)
	for _, src := range scope.subSources {
		sub := scope.Filter
		sub.Source = src
		part, err := loadOne(sub)
		if err != nil {
			return nil, err
		}
		for ref, list := range part {
			if seen[ref] == nil {
				seen[ref] = make(map[string]bool, len(list))
			}
			for _, a := range list {
				if seen[ref][a.ResultID] {
					continue
				}
				seen[ref][a.ResultID] = true
				merged[ref] = append(merged[ref], a)
				if a.BatchID != "" {
					batchSet[a.BatchID] = true
				}
			}
		}
	}
	if len(batchSet) == 0 {
		return merged, nil
	}
	batchIDs := make([]string, 0, len(batchSet))
	for bid := range batchSet {
		batchIDs = append(batchIDs, bid)
	}
	batchCreated := make(map[string]time.Time, len(batchIDs))
	rows, err := s.pool.Query(ctx, `SELECT id, created_at FROM batches WHERE id = ANY($1::text[])`, batchIDs)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id string
		var ts time.Time
		if err := rows.Scan(&id, &ts); err != nil {
			rows.Close()
			return nil, err
		}
		batchCreated[id] = ts
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for ref, list := range merged {
		if len(list) <= 1 {
			continue
		}
		sort.Slice(list, func(i, j int) bool {
			return compareAttemptsDesc(list[i], list[j], batchCreated)
		})
		merged[ref] = list
	}
	return merged, nil
}

func compareAttemptsDesc(a, b history.Attempt, batchCreated map[string]time.Time) bool {
	da, db := deref(a.AssessmentDate), deref(b.AssessmentDate)
	if (da != "") != (db != "") {
		return da != ""
	}
	if da != db {
		return da > db
	}
	ca, cb := batchCreated[a.BatchID], batchCreated[b.BatchID]
	if !ca.Equal(cb) {
		return ca.After(cb)
	}
	return a.ResultID < b.ResultID
}

func (s *Service) studentHistory(ctx context.Context, filter studentMistakeQueryFilter, scope parsedHistoryScope, items []StudentMistakeView) ([]StudentMistakeView, error) {
	f := scope.Filter
	ids := make([]string, 0, len(items))
	for _, v := range items {
		if f.MatchMastery(v.Mastered) {
			ids = append(ids, v.ID)
		}
	}
	var attempts map[string][]history.Attempt
	var fallback map[string]bool
	var err error
	if len(scope.subSources) <= 1 {
		attempts, fallback, err = f.StudentWithFallback(ctx, s.pool, filter.StudentID, ids)
	} else {
		attempts, err = s.loadMergedAttempts(ctx, scope, func(sf history.Filter) (map[string][]history.Attempt, error) {
			return sf.Student(ctx, s.pool, filter.StudentID, ids)
		})
	}
	if err != nil {
		return nil, err
	}
	out := make([]StudentMistakeView, 0, len(items))
	// The editable record is the mistake, not a particular assessment revision.
	// Keep all visible versions under this ID so selection and mastery stay stable.
	seen := make(map[string]bool, len(items))
	for _, item := range items {
		if seen[item.ID] || !f.MatchMastery(item.Mastered) {
			continue
		}
		seen[item.ID] = true
		item.Attempts = attempts[item.ID]
		if len(item.Attempts) == 0 {
			if fallback[item.ID] && filter.QuestionResultID == "" {
				item.Attempts = []history.Attempt{}
				out = append(out, item)
			}
			continue
		}
		item.AttemptCount = int32(len(item.Attempts))
		// A result link selects the displayed answer, never the editable ID
		// or the number of visible attempts. Reject hidden and out-of-scope links.
		var current string
		if item.Source != nil {
			current = deref(item.Source.QuestionResultID)
		}
		target := firstNonEmpty(filter.QuestionResultID, current)
		index := slices.IndexFunc(item.Attempts, func(a history.Attempt) bool { return a.ResultID == target })
		if index < 0 && filter.QuestionResultID != "" {
			continue
		}
		selected := item.Attempts[max(index, 0)]
		if selected.ResultID != current {
			useHistoricalSource(&item, selected)
		} else if item.StudentWrongLatex == "" {
			item.StudentWrongLatex = selected.StudentAnswer
		}
		selected.ShowAnswers = selected.ShowAnswers && item.Source != nil && item.Source.ShowAnswers
		q := selected.Snapshot(exports.SanitizeSVG)
		item.BodyFallback = selected.NeedsFallback(q)
		if q != nil {
			item.useSnapshot(*selected.AssignmentID, q)
		}
		out = append(out, item)
	}
	return out, nil
}

func useHistoricalSource(item *StudentMistakeView, a history.Attempt) {
	// An older attempt has its own release policy. Do not inherit answers
	// or linked media from the current attempt.
	item.Source = &StudentMistakeSource{
		ClassID: a.ClassID, AssignmentID: a.AssignmentID, AssignmentTitle: a.BatchTitle,
		QuestionResultID: &a.ResultID, QuestionNo: a.QuestionNo, ShowAnswers: a.ShowAnswers,
	}
	if !a.HasCurrentQuestion || deref(item.QuestionID) != deref(a.QuestionID) {
		item.Parts, item.OptionsJson, item.StructuredOptions = []byte("[]"), []byte("[]"), []byte("[]")
		item.OptionLayout, item.FigureKind = "auto", "none"
	}
	item.QuestionID = a.QuestionID
	item.StudentWrongLatex = a.StudentAnswer
	item.AnalysisLatex = ""
	item.FigureSvg = nil
	item.HasFigureImage = false
	item.AnswerSliceURL = nil
	item.FigureMode, item.AnswerSource = "auto", "none"
	item.Parts = withoutHistoricalMedia(sanitizePartsForStudent(item.Parts, false))
	item.StructuredOptions = withoutHistoricalMedia(item.StructuredOptions)
	item.Corrections = append([]StudentCorrectionView{}, item.Corrections...)
	for i := range item.Corrections {
		item.Corrections[i].AiReview = nil
	}
}

func (s *Service) classHistory(ctx context.Context, student, owner, class string, scope parsedHistoryScope, items []ClassStudentMistakeItem) ([]ClassStudentMistakeItem, error) {
	f := scope.Filter
	ids := make([]string, 0, len(items))
	for _, item := range items {
		if f.MatchMastery(item.StudentMastered) {
			ids = append(ids, item.QuestionResultID)
		}
	}
	attempts, err := s.loadMergedAttempts(ctx, scope, func(sf history.Filter) (map[string][]history.Attempt, error) {
		return sf.Class(ctx, s.pool, student, ids, owner, class)
	})
	if err != nil {
		return nil, err
	}
	out := make([]ClassStudentMistakeItem, 0, len(items))
	index := map[string]int{}
	for _, item := range items {
		list := attempts[item.QuestionResultID]
		for _, a := range list {
			i, ok := index[a.Key()]
			if !ok {
				i = len(out)
				index[a.Key()] = i
				item.AttemptCount = 0
				out = append(out, item)
			}
			out[i].Attempts = append(out[i].Attempts, a)
			out[i].AttemptCount++
		}
	}
	return out, nil
}

func (s *Service) computeClassMistakeDiagnostics(ctx context.Context, ownerID, classID string, orderedBatchIDs []string) (*ClassMistakeDiagnostics, error) {
	diag := &ClassMistakeDiagnostics{}
	if len(orderedBatchIDs) == 0 {
		return diag, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT
			s.batch_id,
			(s.student_id IS NULL OR BTRIM(s.student_id) = '') AS is_unbound,
			(
				s.needs_review_count > 0
				OR s.status <> 'done'
				OR COALESCE(CASE WHEN jsonb_typeof(s.grading_anomalies) = 'array' THEN jsonb_array_length(s.grading_anomalies) ELSE 0 END, 0) > 0
				OR EXISTS (
					SELECT 1 FROM question_results r
					WHERE r.submission_id = s.id
					  AND (r.status = 'needs_review' OR r.review_hold IS NOT NULL OR r.recheck->>'status' = 'pending')
				)
			) AS is_pending
		FROM submissions s
		JOIN batches b ON b.id = s.batch_id
		WHERE s.batch_id = ANY($1::text[])
		  AND b.owner_id = $2
		  AND b.class_id = $3`,
		orderedBatchIDs, ownerID, classID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	pendingByBatch := make(map[string]bool)
	unboundByBatch := make(map[string]bool)
	for rows.Next() {
		var bid string
		var isUnbound, isPending bool
		if err := rows.Scan(&bid, &isUnbound, &isPending); err != nil {
			return nil, err
		}
		if isUnbound {
			diag.UnboundSubmissions++
			unboundByBatch[bid] = true
		}
		if isPending {
			diag.PendingReviewSubmissions++
			pendingByBatch[bid] = true
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	diag.PendingReviewBatches = len(pendingByBatch)
	for _, bid := range orderedBatchIDs {
		if pendingByBatch[bid] {
			diag.FirstPendingBatchID = bid
			break
		}
	}
	if diag.FirstPendingBatchID == "" {
		for _, bid := range orderedBatchIDs {
			if unboundByBatch[bid] {
				diag.FirstPendingBatchID = bid
				break
			}
		}
	}
	return diag, nil
}
