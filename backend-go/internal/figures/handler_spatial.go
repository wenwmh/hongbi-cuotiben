package figures

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
)

func (s *Service) handleGetPaperSpatialRegions(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	paper, err := s.q.GetPaperByID(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, paper.OwnerID); err != nil {
		return err
	}

	pages, err := s.q.ListDocumentPagesByPaper(r.Context(), paper.ID)
	if err != nil {
		return err
	}
	rows, err := s.q.ListSpatialRegionsByPaper(r.Context(), paper.ID)
	if err != nil {
		return err
	}

	pageViews := make([]DocumentPageView, 0, len(pages))
	for _, p := range pages {
		pageViews = append(pageViews, toDocumentPageView(p))
	}
	regions := make([]SpatialRegionView, 0, len(rows))
	warnings := 0
	for _, row := range rows {
		rv := SpatialRegionView{
			ID: row.ID, DocumentPageID: row.DocumentPageID, TargetType: row.TargetType,
			TargetID: row.TargetID, SubKey: row.SubKey, BBoxNorm: parseBBoxJSON(row.BboxNorm),
			RawReportedPage: row.RawReportedPage, CropImageKey: row.CropImageKey, CropMode: row.CropMode,
			Origin: row.Origin, VerificationStatus: row.VerificationStatus, VerificationNote: row.VerificationNote,
			DiagramIRVersion: row.DiagramIrVersion, RedrawQualityScore: row.RedrawQualityScore,
			CreatedAt: assets.FormatTime(row.CreatedAt), UpdatedAt: assets.FormatTime(row.UpdatedAt),
			PageIndex: row.PageIndex, PageWidthPx: row.WidthPx, PageHeightPx: row.HeightPx,
			PageFullKey: row.FullImageKey, PagePreviewKey: row.PreviewImageKey,
		}
		if rv.VerificationStatus != "verified" && rv.VerificationStatus != "unverified" {
			warnings++
		}
		regions = append(regions, rv)
	}

	assets.WriteJSON(w, http.StatusOK, map[string]any{
		"paperId":      paper.ID,
		"pages":        pageViews,
		"regions":      regions,
		"warningCount": warnings,
	})
	return nil
}

func (s *Service) handleGetPaperQuestionSpatialProvenance(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	paper, err := s.q.GetPaperByID(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, paper.OwnerID); err != nil {
		return err
	}
	pq, err := s.q.GetPaperQuestionByID(r.Context(), chi.URLParam(r, "qid"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("题目不存在")
		}
		return err
	}
	if pq.PaperID != paper.ID {
		return assets.ErrNotFound("题目不存在")
	}

	qid := pq.QuestionID
	return s.writeQuestionSpatialProvenance(w, r, paper.ID, pq.ID, &qid)
}

func (s *Service) handleGetPoolQuestionSpatialProvenance(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.auth(r)
	if err != nil {
		return err
	}
	if err := requireTeacherOrAdmin(actor); err != nil {
		return err
	}
	q, err := s.q.GetQuestionByID(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		if db.IsNotFound(err) {
			return assets.ErrNotFound("记录不存在")
		}
		return err
	}
	if err := requireOwnerOrAdmin(actor, q.OwnerID); err != nil {
		return err
	}
	row, err := s.q.FindPrimaryPaperQuestionForPoolQuestion(r.Context(), sqlcgen.FindPrimaryPaperQuestionForPoolQuestionParams{
		QuestionID: q.ID,
		OwnerID:    q.OwnerID,
	})
	if err != nil {
		if db.IsNotFound(err) {
			assets.WriteJSON(w, http.StatusOK, map[string]any{
				"paperId":         nil,
				"paperQuestionId": nil,
				"questionId":      q.ID,
				"regions":         []SpatialRegionView{},
				"warningCount":    0,
			})
			return nil
		}
		return err
	}
	return s.writeQuestionSpatialProvenance(w, r, row.PaperID, row.ID, &q.ID)
}

func (s *Service) writeQuestionSpatialProvenance(
	w http.ResponseWriter,
	r *http.Request,
	paperID, pqID string,
	questionID *string,
) error {
	targets := []string{pqID}
	if qid := derefTrim(questionID); qid != "" && qid != pqID {
		targets = append(targets, qid)
	}
	rows, err := s.q.ListSpatialRegionsByTargetsOnPaper(r.Context(), sqlcgen.ListSpatialRegionsByTargetsOnPaperParams{
		OwnerID: paperID,
		Column2: targets,
	})
	if err != nil {
		return err
	}
	regions := make([]SpatialRegionView, 0, len(rows))
	warnings := 0
	for _, row := range rows {
		rv := SpatialRegionView{
			ID: row.ID, DocumentPageID: row.DocumentPageID, TargetType: row.TargetType,
			TargetID: row.TargetID, SubKey: row.SubKey, BBoxNorm: parseBBoxJSON(row.BboxNorm),
			RawReportedPage: row.RawReportedPage, CropImageKey: row.CropImageKey, CropMode: row.CropMode,
			Origin: row.Origin, VerificationStatus: row.VerificationStatus, VerificationNote: row.VerificationNote,
			DiagramIRVersion: row.DiagramIrVersion, RedrawQualityScore: row.RedrawQualityScore,
			CreatedAt: assets.FormatTime(row.CreatedAt), UpdatedAt: assets.FormatTime(row.UpdatedAt),
			PageIndex: row.PageIndex, PageWidthPx: row.WidthPx, PageHeightPx: row.HeightPx,
			PageFullKey: row.FullImageKey, PagePreviewKey: row.PreviewImageKey,
		}
		if rv.VerificationStatus != "verified" && rv.VerificationStatus != "unverified" {
			warnings++
		}
		regions = append(regions, rv)
	}
	assets.WriteJSON(w, http.StatusOK, map[string]any{
		"paperId":         paperID,
		"paperQuestionId": pqID,
		"questionId":      questionID,
		"regions":         regions,
		"warningCount":    warnings,
	})
	return nil
}
