package grading

import (
	"container/list"
	"encoding/json"
	"sync"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

const (
	undoTTL        = 15 * time.Minute
	undoMaxEntries = 1000
	undoMaxBytes   = 8 * 1024 * 1024
)

// MistakeRow is the common projection shared by all mistake queries (without raw embedding bytes).
type MistakeRow struct {
	ID                string
	OwnerID           string
	QuestionResultID  *string
	PaperQuestionID   *string
	QuestionID        *string
	Title             string
	StemLatex         string
	StudentWrongLatex string
	AnalysisLatex     string
	FigureSvg         *string
	FigureImageKey    *string
	FigureMode        string
	TopicIds          []byte
	Favorite          bool
	Mastered          bool
	Corrections       []byte
	SimilarItems      []byte
	AttemptCount      int32
	HistoryResultIds  []byte
	NormalizedText    string
	HasEmbedding      bool
	EmbeddingSpace    string
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

type releasedSliceEntry struct {
	Key      string
	ResultID string
}

type releasedUndoAssets struct {
	Figures     []string
	Corrections []string
	Slices      []releasedSliceEntry
}

// UndoSnapshot stores the exact previous QuestionResult and Mistake state for atomic rollback.
type UndoSnapshot struct {
	StateOnly                    bool
	Idempotent                   bool
	Token                        string
	OwnerID                      string
	BatchID                      string
	ResultID                     string
	StudentOwnerID               *string
	ExpectedResultDigest         string
	ExpectedMistakeID            *string
	ExpectedMistakeDigest        *string
	ExpectedStudentMistakeID     *string
	ExpectedStudentMistakeDigest *string
	PreviousResult               sqlcgen.QuestionResult
	PreviousRecheckAudit         *recheckAuditState
	PreviousMistake              *MistakeRow
	PreviousStudentMistake       *MistakeRow
	ApproxBytes                  int
	ExpiresAt                    time.Time
}

// UndoStore is a thread-safe bounded LRU snapshot store (15m TTL, <=1000 entries, <=8MB).
type UndoStore struct {
	mu         sync.Mutex
	order      *list.List
	byToken    map[string]*list.Element
	totalBytes int
	nowFn      func() time.Time
}

func newUndoStore(nowFn func() time.Time) *UndoStore {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &UndoStore{
		order:   list.New(),
		byToken: make(map[string]*list.Element),
		nowFn:   nowFn,
	}
}

func resultVersionDigest(row sqlcgen.QuestionResult) string {
	return sha256JSON(toQuestionResultView(row))
}

func mistakeVersionDigest(m *MistakeRow) string {
	if m == nil {
		return ""
	}
	return sha256JSON(struct {
		ID                string          `json:"id"`
		OwnerID           string          `json:"ownerId"`
		QuestionResultID  *string         `json:"questionResultId"`
		PaperQuestionID   *string         `json:"paperQuestionId"`
		QuestionID        *string         `json:"questionId"`
		Title             string          `json:"title"`
		StemLatex         string          `json:"stemLatex"`
		StudentWrongLatex string          `json:"studentWrongLatex"`
		AnalysisLatex     string          `json:"analysisLatex"`
		FigureSvg         *string         `json:"figureSvg"`
		FigureImageKey    *string         `json:"figureImageKey"`
		FigureMode        string          `json:"figureMode"`
		TopicIds          json.RawMessage `json:"topicIds"`
		Favorite          bool            `json:"favorite"`
		Mastered          bool            `json:"mastered"`
		Corrections       json.RawMessage `json:"corrections"`
		SimilarItems      json.RawMessage `json:"similarItems"`
		AttemptCount      int32           `json:"attemptCount"`
		HistoryResultIds  json.RawMessage `json:"historyResultIds"`
		NormalizedText    string          `json:"normalizedText"`
		EmbeddingSpace    string          `json:"embeddingSpace"`
		UpdatedAt         string          `json:"updatedAt"`
	}{
		ID:                m.ID,
		OwnerID:           m.OwnerID,
		QuestionResultID:  m.QuestionResultID,
		PaperQuestionID:   m.PaperQuestionID,
		QuestionID:        m.QuestionID,
		Title:             m.Title,
		StemLatex:         m.StemLatex,
		StudentWrongLatex: m.StudentWrongLatex,
		AnalysisLatex:     m.AnalysisLatex,
		FigureSvg:         m.FigureSvg,
		FigureImageKey:    m.FigureImageKey,
		FigureMode:        m.FigureMode,
		TopicIds:          rawJSONOrEmptyArray(m.TopicIds),
		Favorite:          m.Favorite,
		Mastered:          m.Mastered,
		Corrections:       rawJSONOrEmptyArray(m.Corrections),
		SimilarItems:      rawJSONOrEmptyArray(m.SimilarItems),
		AttemptCount:      m.AttemptCount,
		HistoryResultIds:  rawJSONOrEmptyArray(m.HistoryResultIds),
		NormalizedText:    m.NormalizedText,
		EmbeddingSpace:    m.EmbeddingSpace,
		UpdatedAt:         formatTime(m.UpdatedAt),
	})
}

func collectMistakeCorrectionImageKeys(m *MistakeRow) []string {
	if m == nil || isNullJSON(m.Corrections) {
		return nil
	}
	var items []struct {
		ImageKey *string `json:"imageKey"`
	}
	if err := json.Unmarshal(m.Corrections, &items); err != nil {
		return nil
	}
	out := make([]string, 0, len(items))
	for _, it := range items {
		if it.ImageKey != nil && *it.ImageKey != "" {
			out = append(out, *it.ImageKey)
		}
	}
	return out
}

func (u *UndoStore) collectReleased(snap *UndoSnapshot) releasedUndoAssets {
	var rel releasedUndoAssets
	if snap.PreviousMistake != nil && snap.PreviousMistake.FigureImageKey != nil {
		rel.Figures = append(rel.Figures, *snap.PreviousMistake.FigureImageKey)
	}
	if snap.PreviousStudentMistake != nil && snap.PreviousStudentMistake.FigureImageKey != nil {
		rel.Figures = append(rel.Figures, *snap.PreviousStudentMistake.FigureImageKey)
	}
	rel.Corrections = append(rel.Corrections, collectMistakeCorrectionImageKeys(snap.PreviousMistake)...)
	rel.Corrections = append(rel.Corrections, collectMistakeCorrectionImageKeys(snap.PreviousStudentMistake)...)
	if snap.PreviousResult.AnswerSliceKey != nil && *snap.PreviousResult.AnswerSliceKey != "" {
		rel.Slices = append(rel.Slices, releasedSliceEntry{
			Key:      *snap.PreviousResult.AnswerSliceKey,
			ResultID: snap.ResultID,
		})
	}
	return rel
}

func mergeReleased(dst *releasedUndoAssets, src releasedUndoAssets) {
	dst.Figures = append(dst.Figures, src.Figures...)
	dst.Corrections = append(dst.Corrections, src.Corrections...)
	dst.Slices = append(dst.Slices, src.Slices...)
}

func (u *UndoStore) deleteElemLocked(elem *list.Element) releasedUndoAssets {
	snap := elem.Value.(*UndoSnapshot)
	u.order.Remove(elem)
	delete(u.byToken, snap.Token)
	u.totalBytes -= snap.ApproxBytes
	if u.totalBytes < 0 {
		u.totalBytes = 0
	}
	return u.collectReleased(snap)
}

// Save stores a new UndoSnapshot, evicting expired, same-result, and LRU entries.
func (u *UndoStore) Save(snap UndoSnapshot) releasedUndoAssets {
	u.mu.Lock()
	defer u.mu.Unlock()
	now := u.nowFn()
	var rel releasedUndoAssets
	for el := u.order.Front(); el != nil; {
		next := el.Next()
		cur := el.Value.(*UndoSnapshot)
		if !cur.ExpiresAt.After(now) || cur.ResultID == snap.ResultID {
			mergeReleased(&rel, u.deleteElemLocked(el))
		}
		el = next
	}
	approx := len(mustJSON(toQuestionResultView(snap.PreviousResult))) + 512
	if snap.PreviousMistake != nil {
		approx += len(mustJSON(snap.PreviousMistake))
	}
	if snap.PreviousStudentMistake != nil {
		approx += len(mustJSON(snap.PreviousStudentMistake))
	}
	if approx > undoMaxBytes {
		return rel
	}
	for u.order.Len() >= undoMaxEntries || u.totalBytes+approx > undoMaxBytes {
		oldest := u.order.Front()
		if oldest == nil {
			break
		}
		mergeReleased(&rel, u.deleteElemLocked(oldest))
	}
	snap.ApproxBytes = approx
	if snap.ExpiresAt.IsZero() {
		snap.ExpiresAt = now.Add(undoTTL)
	}
	copySnap := snap
	elem := u.order.PushBack(&copySnap)
	u.byToken[snap.Token] = elem
	u.totalBytes += approx
	return rel
}

// Get returns a valid non-expired snapshot copy for token without deleting it.
func (u *UndoStore) Get(token string) (*UndoSnapshot, bool) {
	u.mu.Lock()
	defer u.mu.Unlock()
	elem, ok := u.byToken[token]
	if !ok {
		return nil, false
	}
	snap := elem.Value.(*UndoSnapshot)
	if !snap.ExpiresAt.After(u.nowFn()) {
		return nil, false
	}
	cp := *snap
	return &cp, true
}

// Delete removes token from store and returns released asset keys.
func (u *UndoStore) Delete(token string) releasedUndoAssets {
	u.mu.Lock()
	defer u.mu.Unlock()
	elem, ok := u.byToken[token]
	if !ok {
		return releasedUndoAssets{}
	}
	return u.deleteElemLocked(elem)
}

// InvalidateResult removes any cached undo snapshot belonging to resultID.
func (u *UndoStore) InvalidateResult(resultID string) releasedUndoAssets {
	u.mu.Lock()
	defer u.mu.Unlock()
	var rel releasedUndoAssets
	for el := u.order.Front(); el != nil; {
		next := el.Next()
		cur := el.Value.(*UndoSnapshot)
		if cur.ResultID == resultID {
			mergeReleased(&rel, u.deleteElemLocked(el))
		}
		el = next
	}
	return rel
}

// RetainedKeys returns active figure, correction, and slice keys still referenced by live undo snapshots.
func (u *UndoStore) RetainedKeys() (figures, corrections, slices map[string]bool) {
	u.mu.Lock()
	defer u.mu.Unlock()
	now := u.nowFn()
	figures = make(map[string]bool)
	corrections = make(map[string]bool)
	slices = make(map[string]bool)
	for el := u.order.Front(); el != nil; el = el.Next() {
		snap := el.Value.(*UndoSnapshot)
		if !snap.ExpiresAt.After(now) {
			continue
		}
		if snap.PreviousMistake != nil && snap.PreviousMistake.FigureImageKey != nil {
			figures[*snap.PreviousMistake.FigureImageKey] = true
		}
		if snap.PreviousStudentMistake != nil && snap.PreviousStudentMistake.FigureImageKey != nil {
			figures[*snap.PreviousStudentMistake.FigureImageKey] = true
		}
		for _, k := range collectMistakeCorrectionImageKeys(snap.PreviousMistake) {
			corrections[k] = true
		}
		for _, k := range collectMistakeCorrectionImageKeys(snap.PreviousStudentMistake) {
			corrections[k] = true
		}
		if snap.PreviousResult.AnswerSliceKey != nil && *snap.PreviousResult.AnswerSliceKey != "" {
			slices[*snap.PreviousResult.AnswerSliceKey] = true
		}
	}
	return figures, corrections, slices
}
