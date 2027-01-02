package extract

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

func isProtectedPoolQuestion(poolStatus, answerSource string) bool {
	return poolStatus == "verified" && (answerSource == "teacher" || answerSource == "official")
}

func loadReferencedPoolQuestionIDs(
	ctx context.Context,
	dbtx interface {
		Query(context.Context, string, ...any) (pgx.Rows, error)
	},
	qids []string,
) (map[string]bool, error) {
	refs := make(map[string]bool)
	if len(qids) == 0 || dbtx == nil {
		return refs, nil
	}
	rows, err := dbtx.Query(ctx, `
		SELECT DISTINCT question_id FROM question_results WHERE question_id = ANY($1::text[])
		UNION
		SELECT DISTINCT question_id FROM mistakes WHERE question_id = ANY($1::text[])`,
		qids,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var qid string
		if err := rows.Scan(&qid); err != nil {
			return nil, err
		}
		if qid != "" {
			refs[qid] = true
		}
	}
	return refs, rows.Err()
}

type plannedExtractRow struct {
	orderIdx      int
	row           ExtractedQuestionRow
	slotID        string
	resolvedQID   string
	prevCreatedAt time.Time
	stemFigKey    *string
	stemAudit     *figures.QualityAudit
	partCrops     map[string]croppedFigureAsset
	optCrops      map[string]croppedFigureAsset
	optsJSONRaw   []byte
	structOptsRaw []byte
	partsRaw      []byte
	nextOpts      []figures.StructuredOption
	nextParts     []figures.QuestionPart
	kpsRaw        []byte
	rubricRaw     []byte
	diagSpecRaw   []byte
	fp            string
	figMode       string
	optLayout     string
}

func buildPlannedExtractRows(
	rows []ExtractedQuestionRow,
	crops cropBundle,
	oldPQsByNorm map[string][]sqlcgen.ListPaperQuestionsByPaperIDRow,
	lockedPoolByID map[string]sqlcgen.LockQuestionsByIDsRow,
	referencedPoolQIDs map[string]bool,
	stamp time.Time,
) ([]plannedExtractRow, map[string]bool, map[string]int32, map[string]struct{}) {
	keptSlots := make(map[string]bool, len(rows))
	usageDec := make(map[string]int32)
	dropSpatialSet := make(map[string]struct{})
	reusedInPlace := make(map[string]bool)
	plans := make([]plannedExtractRow, 0, len(rows))

	for orderIdx, row := range rows {
		normNo := NormalizeQuestionNo(row.No)
		var prevPQ sqlcgen.ListPaperQuestionsByPaperIDRow
		hadPrev := false
		if queue := oldPQsByNorm[normNo]; len(queue) > 0 {
			prevPQ = queue[0]
			hadPrev = true
			if len(queue) == 1 {
				delete(oldPQsByNorm, normNo)
			} else {
				oldPQsByNorm[normNo] = queue[1:]
			}
		}

		slotID := uuid.NewString()
		if hadPrev {
			slotID = prevPQ.ID
		}
		keptSlots[slotID] = true

		var stemFigKey *string
		var stemAudit *figures.QualityAudit
		if ca, ok := crops.StemByIdx[orderIdx]; ok {
			k := ca.Key
			stemFigKey = &k
			a := ca.Audit
			stemAudit = &a
		}
		optCrops := crops.OptByIdx[orderIdx]
		partCrops := crops.PartByIdx[orderIdx]

		optLayout := normalizeOptionLayout(row.OptionLayout)
		if splitLayout, ok := crops.AutoSplitLayoutByIdx[orderIdx]; ok && splitLayout != "" {
			optLayout = splitLayout
		}
		baseOpts := row.StructuredOptions
		if len(baseOpts) == 0 && len(optCrops) > 0 {
			for _, k := range []string{"A", "B", "C", "D"} {
				if _, ok := optCrops["::"+k]; ok {
					baseOpts = append(baseOpts, figures.StructuredOption{Key: k})
				}
			}
		}
		nextOpts := make([]figures.StructuredOption, len(baseOpts))
		for i, o := range baseOpts {
			nextOpts[i] = o
			if optCrops != nil {
				if ca, ok := optCrops["::"+strings.ToUpper(o.Key)]; ok {
					k := ca.Key
					nextOpts[i].FigureImageKey = &k
				}
			}
		}
		nextParts := make([]figures.QuestionPart, len(row.Parts))
		for i, p := range row.Parts {
			nextParts[i] = p
			if partCrops != nil {
				if ca, ok := partCrops[p.ID]; ok {
					k := ca.Key
					nextParts[i].FigureImageKey = &k
				} else if ca, ok := partCrops[NormalizeQuestionNo(p.PartNo)]; ok {
					k := ca.Key
					nextParts[i].FigureImageKey = &k
				}
			}
			nextParts[i].StructuredOptions = make([]figures.StructuredOption, len(p.StructuredOptions))
			for j, po := range p.StructuredOptions {
				nextParts[i].StructuredOptions[j] = po
				if optCrops != nil {
					if ca, ok := optCrops[p.ID+"::"+strings.ToUpper(po.Key)]; ok {
						k := ca.Key
						nextParts[i].StructuredOptions[j].FigureImageKey = &k
					}
				}
			}
		}

		plannedID := ""
		if orderIdx < len(crops.PoolQIDByIdx) {
			plannedID = crops.PoolQIDByIdx[orderIdx]
		}
		var resolvedQID string
		prevCreatedAt := stamp
		if hadPrev && prevPQ.QuestionID != "" {
			if lq, ok := lockedPoolByID[prevPQ.QuestionID]; ok &&
				lq.UsageCount <= 1 &&
				!reusedInPlace[lq.ID] &&
				!referencedPoolQIDs[lq.ID] &&
				!isProtectedPoolQuestion(lq.PoolStatus, lq.AnswerSource) {
				resolvedQID = lq.ID
				prevCreatedAt = lq.CreatedAt
				reusedInPlace[lq.ID] = true
			} else if ok {
				usageDec[lq.ID]++
				if plannedID != "" && plannedID != lq.ID {
					resolvedQID = plannedID
				} else {
					resolvedQID = uuid.NewString()
				}
			} else if plannedID != "" {
				resolvedQID = plannedID
			} else {
				resolvedQID = uuid.NewString()
			}
			if prevPQ.QuestionID != slotID {
				dropSpatialSet[prevPQ.QuestionID] = struct{}{}
			}
		} else if plannedID != "" {
			resolvedQID = plannedID
		} else {
			resolvedQID = uuid.NewString()
		}
		if resolvedQID != slotID {
			dropSpatialSet[resolvedQID] = struct{}{}
		}

		normOpts := normalizeStructuredOptionsSlice(nextOpts)
		normParts := normalizeQuestionPartsSlice(nextParts)
		optsJSONRaw, _ := json.Marshal(row.OptionsJson)
		structOptsRaw, _ := json.Marshal(normOpts)
		partsRaw, _ := json.Marshal(normParts)
		kpsRaw, _ := json.Marshal(normalizeKnowledgePoints(row.KnowledgePoints))
		rubricRaw, _ := json.Marshal(normalizeRubric(row.Rubric))
		var diagSpecRaw []byte
		if clamped := clampDiagramSpec(row.DiagramSpec); len(clamped) > 0 {
			diagSpecRaw, _ = json.Marshal(clamped)
		}
		fp := figures.ComputeQuestionFingerprint(row.Kind, row.StemLatex, nextOpts, row.OptionsJson, nextParts)
		figMode := row.FigureMode
		if row.FigureSvg != nil && *row.FigureSvg != "" && figMode == "svg" {
			figMode = "svg"
		} else if figMode == "" {
			figMode = "auto"
		}

		plans = append(plans, plannedExtractRow{
			orderIdx: orderIdx, row: row, slotID: slotID, resolvedQID: resolvedQID,
			prevCreatedAt: prevCreatedAt, stemFigKey: stemFigKey, stemAudit: stemAudit,
			partCrops: partCrops, optCrops: optCrops, optsJSONRaw: optsJSONRaw,
			structOptsRaw: structOptsRaw, partsRaw: partsRaw, nextOpts: normOpts, nextParts: normParts,
			kpsRaw: kpsRaw, rubricRaw: rubricRaw, diagSpecRaw: diagSpecRaw, fp: fp, figMode: figMode,
			optLayout: optLayout,
		})
	}
	return plans, keptSlots, usageDec, dropSpatialSet
}
