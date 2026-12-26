package extract

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"golang.org/x/image/webp"
)

func TestAnswerEvidenceUDS(t *testing.T) {
	const service = "../../../services/py-tools"
	cmd := exec.Command("uv", "run", "--frozen", "python", "-c", "import sys; print(sys.executable)")
	cmd.Dir = service
	python, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	root := t.TempDir()
	socket := filepath.Join(root, "test.sock")
	server := exec.CommandContext(ctx, strings.TrimSpace(string(python)), "-c", `
from PIL import Image
import uvicorn, os
for i in range(24):
    Image.new('RGB',(100,100), (i%4*76,i//4%3*88,i//12*160)).save(os.path.join(os.environ['HONGBI_DATA_DIR'], f'{i}.png'))
uvicorn.run('app:app', uds=os.environ['TEST_SOCKET'], log_level='error')
`)
	server.Dir = service
	server.Env = append(os.Environ(), "TEST_SOCKET="+socket, "HONGBI_DATA_DIR="+root, "HONGBI_WORK_DIR="+root)
	server.Stderr = os.Stderr
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cancel(); _ = server.Wait() }()
	client, err := pytools.NewClient(pytools.Config{UDSPath: socket})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	for client.Health(ctx) != nil {
		if ctx.Err() != nil {
			t.Fatal("py-tools failed to start")
		}
		time.Sleep(50 * time.Millisecond)
	}
	bbox := [4]float64{0, 0, 1000, 1000}
	for _, mode := range []string{pytools.CropStem, pytools.CropOption, pytools.CropRaw} {
		_, err := client.ImageCropSlice(ctx, pytools.CropSliceRequest{SourceKey: "0.png", Mode: mode, BBox: &bbox, OutputRelKey: "crop.jpg"})
		if err != nil {
			t.Fatal(err)
		}
	}
	zoom, err := client.ImageCropSlice(ctx, pytools.CropSliceRequest{Operation: pytools.CropAndZoom, SourceKey: "0.png", BBox: &bbox, OutputRelKey: "zoom.jpg"})
	if err != nil || zoom.Width != 200 || zoom.Height != 200 || zoom.Mime != "image/jpeg" {
		t.Fatalf("zoom: %+v %v", zoom, err)
	}
	_, tool := agent.BuildPyToolsSet(agent.PyToolsBridgeConfig{
		PyTools: client, WorkDir: root, PageSourceKeys: map[int]string{1: "0.png"},
	})
	for _, tc := range []struct{ scale, pixels int }{{-1, 100}, {2, 200}, {9, 300}} {
		args := fmt.Sprintf(`{"page":1,"bbox":[0,0,1000,1000],"scale":%d}`, tc.scale)
		output, err := tool(ctx, "crop_and_zoom", []byte(args))
		if err != nil || output.ImageMime != "image/jpeg" || !strings.Contains(output.Text, fmt.Sprintf("%dx%d", tc.pixels, tc.pixels)) {
			t.Fatalf("zoom %d: %s %v", tc.scale, output.Text, err)
		}
	}
	for _, tc := range []struct {
		key, mode string
		status    int
	}{
		{"missing.png", pytools.CropRaw, 404}, {"0.png", "raw_manual", 422},
	} {
		_, err := client.ImageCropSlice(ctx, pytools.CropSliceRequest{SourceKey: tc.key, Mode: tc.mode, BBox: &bbox, OutputRelKey: "error.jpg"})
		if pytools.StatusCode(err) != tc.status {
			t.Fatalf("expected HTTP %d, got %v", tc.status, err)
		}
	}
	t.Run("sorted reference pixels", func(t *testing.T) {
		worker := ExtractPaperWorker{PyTools: client, WorkDir: root}
		input := ExtractPaperInput{CropReferenceImage: worker.cropReference(map[int]string{1: "0.png", 2: "23.png"})}
		pages := []agent.PageImage{{Page: 2}, {Page: 1}}
		sources := numberLogicalPages(pages)
		for i, wantRed := range []int{228, 0} {
			row := ExtractedQuestionRow{FigurePage: &pages[i].Page}
			sources.restore(&row)
			ref, err := input.referenceLoader(row.FigurePage, &bbox)(ctx)
			if err != nil {
				t.Fatal(err)
			}
			data, err := base64.StdEncoding.DecodeString(ref.Data)
			if err != nil {
				t.Fatal(err)
			}
			img, err := jpeg.Decode(bytes.NewReader(data))
			if err != nil {
				t.Fatal(err)
			}
			red, _, _, _ := img.At(50, 50).RGBA()
			if absDiff(int(red>>8), wantRed) > 4 {
				t.Fatalf("logical page %d got red=%d, want %d", i+1, red>>8, wantRed)
			}
		}
	})
	for n := 1; n <= assets.MaxAnswerRegions; n++ {
		regs := make([]pytools.AnswerSliceRegion, n)
		for i := range regs {
			regs[i] = pytools.AnswerSliceRegion{SourceKey: fmt.Sprintf("%d.png", i), BBox: bbox, Kind: "work"}
		}
		regs[n-1].Kind = "annotated_figure"
		data, err := assets.BuildAnswerSlice(ctx, client, root, pytools.CropSliceRequest{Regions: regs}, 8<<20, nil)
		if err != nil {
			t.Fatalf("%d: %v", n, err)
		}
		img, err := webp.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		if height := img.Bounds().Dy(); height != 108*n-8 {
			t.Fatalf("%d: height %d", n, height)
		}
		// Each page has a unique color, separated by more than twice the
		// tolerance for lossy WebP and video-range YCbCr conversion.
		for i := range regs {
			r, g, b, _ := img.At(50, i*108+50).RGBA()
			if absDiff(int(r>>8), i%4*76) > 26 || absDiff(int(g>>8), i/4%3*88) > 26 || absDiff(int(b>>8), i/12*160) > 26 {
				t.Fatalf("%d: wrong pixels at %d: %d %d %d", n, i, r>>8, g>>8, b>>8)
			}
		}
	}
}

func absDiff(a, b int) int { return max(a, b) - min(a, b) }
