package exports

import (
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

const printableHTMLCSP = "sandbox allow-modals; default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

func (h *Handler) handleBatchMistakesZip(w http.ResponseWriter, r *http.Request) error {
	actor, err := h.requireTeacher(r)
	if err != nil {
		return err
	}
	if err := h.limitExport(actor.ID); err != nil {
		return err
	}
	batchID, err := validateIDParam(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}

	now := h.nowFn()
	pkg, err := LoadBatchMistakePackageWithLimit(r.Context(), h.queries, h.store, actor, batchID, now, h.maxBundleBytes)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return classifyExportStreamError(err)
	}

	headers := map[string]string{
		"Content-Type":        "application/zip",
		"Content-Disposition": ContentDispositionAttachment(pkg.BatchTitle+"-错题巩固包.zip", "mistake-worksheets.zip"),
	}
	return h.spoolAndServe(w, r, actor.ID, headers, nil, func(dst io.Writer) error {
		return StreamBatchMistakesZipWithLimit(r.Context(), dst, h.maxBundleBytes, pkg, h.store, now)
	})
}

func (h *Handler) handleStudentMistakesExport(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Cache-Control", "private, no-store")
	actor, err := h.requireStudent(r)
	if err != nil {
		return err
	}
	if err := h.limitExport(actor.ID); err != nil {
		return err
	}

	var req StudentMistakeExportRequest
	if r.Method == http.MethodPost {
		if err := decodeStrictJSON(w, r, &req); err != nil {
			return err
		}
	} else {
		q := r.URL.Query()
		req.Title = q.Get("title")
		req.Filter = history.FromQuery(q)
		if len(q["source"]) > 1 {
			req.Filter.Source = strings.Join(q["source"], ",")
		}
		req.Format = q.Get("format")
		if v := q.Get("includeAnswers"); v != "" {
			b, bErr := parseStrictBool(v)
			if bErr != nil {
				return bErr
			}
			req.IncludeAnswers = &b
		} else if v := q.Get("showAnswers"); v != "" {
			b, bErr := parseStrictBool(v)
			if bErr != nil {
				return bErr
			}
			req.IncludeAnswers = &b
		}
		if v := q.Get("includeAnalysis"); v != "" {
			b, bErr := parseStrictBool(v)
			if bErr != nil {
				return bErr
			}
			req.IncludeAnalysis = &b
		}
		if v := q.Get("includeStudentWrong"); v != "" {
			b, bErr := parseStrictBool(v)
			if bErr != nil {
				return bErr
			}
			req.IncludeStudentWrong = &b
		}
		if v := q.Get("favorite"); v != "" {
			b, bErr := parseStrictBool(v)
			if bErr != nil {
				return bErr
			}
			req.Favorite = &b
		}
		if v := q.Get("corrected"); v != "" {
			b, bErr := parseStrictBool(v)
			if bErr != nil {
				return bErr
			}
			req.Corrected = &b
		}
		for _, rawVal := range q["mistakeIds"] {
			for _, seg := range strings.Split(rawVal, ",") {
				if id := strings.TrimSpace(seg); id != "" {
					req.MistakeIDs = append(req.MistakeIDs, id)
				}
			}
		}
	}

	req.pool = h.pool
	if err := req.normalizeMultiSource(); err != nil {
		return errBadRequest(err.Error())
	}
	if err := req.Filter.Validate(h.nowFn()); err != nil {
		return errBadRequest(err.Error())
	}
	if len(req.MistakeIDs) > maxWorksheetIDs {
		return errBadRequest(fmt.Sprintf("单次最多导出 %d 道题目", maxWorksheetIDs))
	}
	for _, id := range req.MistakeIDs {
		if _, err := validateIDParam(id); err != nil {
			return err
		}
	}
	format, err := normalizeExportFormat(req.Format, "tex_zip", false)
	if err != nil {
		return err
	}
	wantAnswers := true
	if req.IncludeAnswers != nil {
		wantAnswers = *req.IncludeAnswers
	}
	wantAnalysis := wantAnswers
	if req.IncludeAnalysis != nil {
		wantAnalysis = wantAnswers && *req.IncludeAnalysis
	}
	wantWrong := wantAnswers
	if req.IncludeStudentWrong != nil {
		wantWrong = *req.IncludeStudentWrong
	}

	doc, err := LoadStudentMistakesDocument(r.Context(), h.queries, actor, req, wantAnswers, wantAnalysis, wantWrong)
	if err != nil {
		return err
	}
	return h.streamSingleDocument(w, r, actor.ID, doc, format, "worksheet", doc.Title, RenderOptions{
		ShowAnswers:         wantAnswers,
		IncludeAnalysis:     wantAnalysis,
		IncludeAnswerSpace:  true,
		IncludeStudentWrong: wantWrong,
	})
}

func (h *Handler) streamSingleDocument(
	w http.ResponseWriter,
	r *http.Request,
	userKey string,
	doc *ExportDocument,
	format, baseKind, title string,
	opts RenderOptions,
) error {
	for _, q := range doc.Questions {
		if msg := q.vectorProblem(); msg != "" {
			return errConflict(msg)
		}
	}
	now := h.nowFn()
	switch format {
	case "tex_zip", "md_zip":
		forLaTeX := format == "tex_zip"
		plan := NewAssetPlan()
		plan.MaxBytes = h.maxBundleBytes
		if err := plan.PlanDocumentAssets(r.Context(), h.store, h.transcoder, doc, forLaTeX); err != nil {
			return classifyExportStreamError(err)
		}
		opts.Plan = plan
		opts.IncludeGraphicx = forLaTeX

		entryName := baseKind + ".tex"
		suffix := "latex"
		if !forLaTeX {
			entryName = baseKind + ".md"
			suffix = "markdown"
		}
		headers := map[string]string{
			"Content-Type":        "application/zip",
			"Content-Disposition": ContentDispositionAttachment(title+"-"+suffix+".zip", baseKind+"-"+suffix+".zip"),
		}
		return h.spoolAndServe(w, r, userKey, headers, doc.verifyAccess, func(dst io.Writer) error {
			return StreamDocumentZipWithLimit(r.Context(), dst, h.maxBundleBytes, entryName, doc, forLaTeX, opts, h.store, h.transcoder, now)
		})

	case "html":
		plan := NewAssetPlan()
		plan.MaxBytes = h.maxBundleBytes
		if err := plan.PlanDocumentAssets(r.Context(), h.store, nil, doc, false); err != nil {
			return classifyExportStreamError(err)
		}
		if plan.TotalInlineHTMLBytes >= h.maxBundleBytes {
			return errConflict(ErrBundleBudgetExceeded.Error())
		}
		opts.Plan = plan
		headers := map[string]string{
			"Content-Type":            "text/html; charset=utf-8",
			"Content-Disposition":     ContentDispositionAttachment(title+".html", baseKind+".html"),
			"Content-Security-Policy": printableHTMLCSP,
		}
		return h.spoolAndServe(w, r, userKey, headers, doc.verifyAccess, func(dst io.Writer) error {
			return EmitHTML(r.Context(), dst, doc, HTMLRenderOptions{RenderOptions: opts, Store: h.store})
		})

	case "md":
		headers := map[string]string{
			"Content-Type":        "text/markdown; charset=utf-8",
			"Content-Disposition": ContentDispositionAttachment(title+".md", baseKind+".md"),
		}
		return h.spoolAndServe(w, r, userKey, headers, doc.verifyAccess, func(dst io.Writer) error {
			return EmitMarkdown(dst, doc, opts)
		})

	default: // "tex"
		headers := map[string]string{
			"Content-Type":        "text/plain; charset=utf-8",
			"Content-Disposition": ContentDispositionAttachment(title+".tex", baseKind+".tex"),
		}
		return h.spoolAndServe(w, r, userKey, headers, doc.verifyAccess, func(dst io.Writer) error {
			return EmitLaTeX(dst, doc, opts)
		})
	}
}

func (h *Handler) spoolAndServe(
	w http.ResponseWriter,
	r *http.Request,
	userKey string,
	headers map[string]string,
	verifyAccess func() error,
	writeFn func(dst io.Writer) error,
) error {
	sf, err := h.spool.Open(r.Context(), userKey)
	if err != nil {
		return classifyExportStreamError(err)
	}
	defer sf.Cleanup()

	if err := writeFn(sf); err != nil {
		classified := classifyExportStreamError(err)
		if se, ok := IsStatusError(classified); ok && se.Status >= http.StatusInternalServerError && h.logger != nil {
			h.logger.Warn("export spool build failed before HTTP 200", "status", se.Status, "path", r.URL.Path, "err", err)
		}
		return classified
	}
	size, err := sf.Finalize(r.Context())
	if err != nil {
		return classifyExportStreamError(err)
	}

	if verifyAccess != nil {
		if err := verifyAccess(); err != nil {
			return err
		}
	}
	for k, v := range headers {
		w.Header().Set(k, v)
	}
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		sf.StreamToHTTP(r.Context(), w, h.logger)
	}
	return nil
}
