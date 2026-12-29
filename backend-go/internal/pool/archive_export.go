package pool

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

func (s *Service) exportArchive(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	var request struct {
		QuestionIDs []string `json:"questionIds"`
	}
	if err := s.bridge.DecodeStrictJSON(w, r, defaultBodyLimit, &request); err != nil {
		return err
	}
	ids := request.QuestionIDs
	if len(ids) == 0 || len(ids) > archiveMaxQuestions || len(sortedUnique(ids)) != len(ids) {
		return errBad("请选择 1 至 200 道不同的题目")
	}
	rows, err := s.pool.Query(r.Context(), "SELECT "+poolQuestionSelectFull+`,difficulty,assessment_source,
 (SELECT max(rev.id) FROM question_revisions rev WHERE rev.question_id=questions.id),
 ARRAY(SELECT key FROM (
   SELECT media->>'figureImageKey' AS key FROM question_panels(questions) WHERE NOT vector_only
 ) images WHERE key IS NOT NULL AND (
   EXISTS(SELECT FROM questions src WHERE src.owner_id=$1 AND src.id=split_part(key,'/',2)
     AND starts_with(key,'questions/'||src.id||'/figures/'))
   OR EXISTS(SELECT FROM papers p WHERE p.owner_id=$1 AND p.id=split_part(key,'/',2)
     AND (starts_with(key,'papers/'||p.id||'/figures/')
       OR EXISTS (SELECT FROM paper_items pi WHERE pi.paper_id=p.id AND pi.owner_id=p.owner_id
          AND pi.id=split_part(key,'/',4) AND starts_with(key,'papers/'||p.id||'/questions/'||pi.id||'/figures/'))))
 ) AND NOT EXISTS(SELECT FROM question_figures f WHERE f.image_key=key AND kind='evidence_crop'))
 FROM questions WHERE owner_id=$1 AND id=ANY($2::text[]) ORDER BY array_position($2,id)`, actor.ID, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	manifest := archiveManifest{Version: archiveVersion}
	files := archiveFiles{}
	remaining := archiveMaxBytes
	for rows.Next() {
		var q archiveQuestion
		var approved []string
		row, err := scanPoolQuestionRow(rows, &q.Difficulty, &q.AssessmentSource, &q.Revision, &approved)
		if err != nil {
			return err
		}
		v := buildPoolQuestionView(row, 0, false)
		q.UpdatedAt, q.PoolStatus, q.Subject, q.Kind = v.UpdatedAt, v.PoolStatus, v.Subject, v.Kind
		q.DefaultMaxScore, q.StemLatex, q.OptionsJSON = v.DefaultMaxScore, v.StemLatex, v.OptionsJson
		q.StructuredOptions, q.OptionLayout, q.Parts = v.StructuredOptions, v.OptionLayout, v.Parts
		q.AnswerLatex, q.AnalysisLatex, q.AnswerSource = v.AnswerLatex, v.AnalysisLatex, v.AnswerSource
		q.FigureKind, q.FigureSvg, q.FigureCaption = v.FigureKind, v.FigureSvg, v.FigureCaption
		q.FigureImageKey, q.FigureMode = v.FigureImageKey, v.FigureMode
		q.KnowledgePoints, q.Rubric = v.KnowledgePoints, v.Rubric
		for _, p := range q.panels() {
			svg := archiveSVG(derefStr(*p.svg))
			if svg == nil && derefStr(*p.svg) != "" {
				q.PoolStatus = "incomplete"
			}
			*p.svg = nil
			if svg != nil {
				name := fmt.Sprintf("assets/%d.svg", len(files))
				files[name] = []byte(*svg)
				remaining -= len(*svg)
				*p.svg = &name
			}
			key := derefStr(*p.key)
			*p.key = nil
			if key != "" {
				// Only verified, owned illustration keys may leave the installation.
				if p.vectorOnly || v.PoolStatus != "verified" || history.UnreviewedBitmap(key) ||
					!slices.Contains(approved, key) {
					q.PoolStatus = "incomplete"
					continue
				}
				if s.store == nil {
					return errConflict("配图存储不可用")
				}
				data, err := s.store.Get(r.Context(), key, poolFigureMaxBytes)
				if err != nil {
					return errConflict("无法读取题目配图")
				}
				ext := archiveBitmapExtension(data)
				if ext == "" {
					return errConflict("不支持的配图格式")
				}
				name := fmt.Sprintf("assets/%d.%s", len(files), ext)
				files[name] = data
				remaining -= len(data)
				*p.key = &name
			}
			if remaining < 0 || len(files) >= archiveMaxFiles {
				return errBad("题库包过大，请分批导出")
			}
		}
		raw, err := json.Marshal(q)
		if err != nil {
			return err
		}
		remaining -= len(raw)
		if remaining < 0 {
			return errBad("题库包过大，请分批导出")
		}
		manifest.Questions = append(manifest.Questions, q)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(manifest.Questions) != len(ids) {
		return errNotFound("所选题目不存在")
	}
	return files.write(w, manifest)
}
