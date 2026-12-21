package pytools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestV2ZeroCopyAndImageDiagramClients(t *testing.T) {
	origDelays := retry503Delays
	retry503Delays = []time.Duration{5 * time.Millisecond, 5 * time.Millisecond}
	defer func() { retry503Delays = origDelays }()

	var retryHits atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/v2/pdf/info-file", func(w http.ResponseWriter, r *http.Request) {
		var req PDFInfoFileRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if req.SourceKey != "papers/p1/src.pdf" {
			http.Error(w, `{"detail":"source file not found"}`, http.StatusNotFound)
			return
		}
		_ = json.NewEncoder(w).Encode(PDFInfoFileResponse{Pages: 6, PageCount: 6})
	})

	mux.HandleFunc("/v2/pdf/render-to-dir", func(w http.ResponseWriter, r *http.Request) {
		var req PDFRenderToDirRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(PDFRenderToDirResponse{
			PageCount: 2,
			Pages: []RenderedPageMeta{{
				Page:           1,
				WidthPx:        1654,
				HeightPx:       2339,
				RotationDeg:    0,
				PDFMatrix:      [6]float64{2.78, 0, 0, 2.78, 0, 0},
				FullRelPath:    req.OutputDir + "/page-0001-full.jpg",
				PreviewRelPath: req.OutputDir + "/page-0001-preview.jpg",
			}},
		})
	})

	mux.HandleFunc("/v2/image/crop-slice", func(w http.ResponseWriter, r *http.Request) {
		if retryHits.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"detail":"Image tools queue full; retry later"}`))
			return
		}
		var req CropSliceRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if req.Operation != "figure_crop" || req.Mode != "option" || req.BBox == nil {
			http.Error(w, `{"detail":"bad crop request"}`, http.StatusUnprocessableEntity)
			return
		}
		_ = json.NewEncoder(w).Encode(CropSliceResponse{
			Operation:         "figure_crop",
			OutputRelPath:     req.OutputRelKey,
			Width:             420,
			Height:            310,
			Mime:              "image/jpeg",
			Bytes:             18432,
			TrimmedEdges:      true,
			CleanedBackground: true,
		})
	})

	mux.HandleFunc("/image/detect-corners", func(w http.ResponseWriter, r *http.Request) {
		var in map[string]string
		_ = json.NewDecoder(r.Body).Decode(&in)
		if _, err := base64.StdEncoding.DecodeString(in["data"]); err != nil {
			http.Error(w, `{"detail":"invalid base64"}`, http.StatusUnprocessableEntity)
			return
		}
		_ = json.NewEncoder(w).Encode(DetectCornersResponse{
			Corners:   [4][2]float64{{50, 50}, {950, 50}, {950, 950}, {50, 950}},
			Confident: true,
			Width:     1200,
			Height:    1600,
		})
	})

	mux.HandleFunc("/image/scan", func(w http.ResponseWriter, r *http.Request) {
		var in map[string]any
		_ = json.NewDecoder(r.Body).Decode(&in)
		_ = json.NewEncoder(w).Encode(ScanDocumentResponse{
			Data:        base64.StdEncoding.EncodeToString([]byte("scanned-jpg")),
			Width:       1200,
			Height:      1600,
			AppliedWarp: in["mode"] == "perspective_scan",
			Confident:   true,
			Corners:     [4][2]float64{{0, 0}, {1000, 0}, {1000, 1000}, {0, 1000}},
		})
	})

	mux.HandleFunc("/diagram/render", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Spec map[string]any `json:"spec"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		if in.Spec["kind"] == "illustration" {
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = w.Write([]byte(`{"detail":"bitmap illustration unsupported","error_code":"UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE","fallback":"original_image"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(DiagramRenderResponse{
			SVG:    "<svg/>",
			TikZ:   `\begin{tikzpicture}\end{tikzpicture}`,
			Width:  400,
			Height: 300,
		})
	})

	mux.HandleFunc("/pdf/info", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]int{"page_count": 3})
	})

	mux.HandleFunc("/pdf/render", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"page_count": 3,
			"pages": []RenderedPageBase64{{
				Page:    2,
				Width:   1600,
				Height:  2200,
				Full:    base64.StdEncoding.EncodeToString([]byte("full-jpg")),
				Preview: base64.StdEncoding.EncodeToString([]byte("prev-jpg")),
			}},
		})
	})

	// Test over Unix Domain Socket to verify UDS zero-copy transport end-to-end
	sockPath := filepath.Join(t.TempDir(), "pytools-v2.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer ln.Close()
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	c, err := NewClient(Config{UDSPath: "unix://" + sockPath, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer c.Close()

	ctx := context.Background()

	info, err := c.PDFInfoFile(ctx, PDFInfoFileRequest{SourceKey: "papers/p1/src.pdf"})
	if err != nil || info.PageCount != 6 || info.Pages != 6 {
		t.Fatalf("PDFInfoFile failed: info=%+v err=%v", info, err)
	}

	p1 := 1
	rendered, err := c.PDFRenderToDir(ctx, PDFRenderToDirRequest{
		SourceKey: "papers/p1/src.pdf",
		OutputDir: "render-p1",
		StartPage: &p1,
		EndPage:   &p1,
	})
	if err != nil || rendered.PageCount != 2 || len(rendered.Pages) != 1 || rendered.Pages[0].FullRelPath != "render-p1/page-0001-full.jpg" {
		t.Fatalf("PDFRenderToDir failed: rendered=%+v err=%v", rendered, err)
	}

	bbox := [4]float64{100, 200, 450, 520}
	crop, err := c.ImageCropSlice(ctx, CropSliceRequest{
		Operation:    "figure_crop",
		SourceKey:    "papers/p1/pages/page-1-full.jpg",
		SourceRoot:   "data",
		OutputRelKey: "crops/opt-A.jpg",
		BBox:         &bbox,
		Mode:         "option",
	})
	if err != nil || crop.Width != 420 || !crop.CleanedBackground || retryHits.Load() != 2 {
		t.Fatalf("ImageCropSlice with 503 retry failed: crop=%+v retries=%d err=%v", crop, retryHits.Load(), err)
	}

	corners, err := c.DetectDocumentCorners(ctx, []byte("fake-jpeg"))
	if err != nil || !corners.Confident || corners.Width != 1200 {
		t.Fatalf("DetectDocumentCorners failed: %+v err=%v", corners, err)
	}

	cPts := [4][2]float64{{10, 10}, {990, 10}, {990, 990}, {10, 990}}
	scanned, err := c.ScanDocumentImage(ctx, ScanDocumentRequest{
		ImageData: []byte("fake-jpeg"),
		Mode:      "perspective_scan",
		Corners:   &cPts,
		Deskew:    true,
	})
	if err != nil || !scanned.AppliedWarp {
		t.Fatalf("ScanDocumentImage failed: %+v err=%v", scanned, err)
	}

	diag, err := c.RenderDiagram(ctx, map[string]any{"kind": "geometry"}, nil, nil)
	if err != nil || diag.SVG != "<svg/>" {
		t.Fatalf("RenderDiagram ok failed: %+v err=%v", diag, err)
	}

	_, err = c.RenderDiagram(ctx, map[string]any{"kind": "illustration"}, nil, nil)
	if !IsUnsupportedDiagramFallback(err) {
		t.Fatalf("expected IsUnsupportedDiagramFallback=true, got err=%v", err)
	}
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 422 || apiErr.Fallback != "original_image" {
		t.Fatalf("unexpected APIError: %+v", apiErr)
	}

	// Multipart fallback test over TCP
	tcpSrv := httptest.NewServer(mux)
	defer tcpSrv.Close()
	tcpClient, err := NewClient(Config{BaseURL: tcpSrv.URL, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("NewClient TCP: %v", err)
	}
	defer tcpClient.Close()

	cnt, err := tcpClient.PDFPageCountMultipart(ctx, []byte("%PDF-1.7"), "application/pdf")
	if err != nil || cnt != 3 {
		t.Fatalf("PDFPageCountMultipart failed: cnt=%d err=%v", cnt, err)
	}
	pg, err := tcpClient.PDFRenderSinglePageMultipart(ctx, []byte("%PDF-1.7"), "application/pdf", 2)
	if err != nil || pg.Page != 2 || pg.Width != 1600 {
		t.Fatalf("PDFRenderSinglePageMultipart failed: pg=%+v err=%v", pg, err)
	}
}
