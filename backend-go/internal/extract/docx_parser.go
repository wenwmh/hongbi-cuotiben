package extract

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"io"
	"path"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	_ "golang.org/x/image/bmp"
	_ "golang.org/x/image/tiff"
	_ "golang.org/x/image/webp"
)

const (
	DocxMaxBytes            = 15_000_000
	DocxXMLMaxBytes         = 15_000_000
	DocxRelsMaxBytes        = 2_000_000
	DocxMaxZipEntries       = 2048
	DocxMaxElements         = 200_000
	DocxMaxTextChars        = 2_000_000
	DocxMaxImages           = 60
	DocxSingleImageMaxBytes = 5_000_000
	DocxTotalImagesMaxBytes = 25_000_000
	DocxMaxCompressionRatio = 200
	docxRelImageSuffix      = "/relationships/image"
	DocxMimeType            = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
)

// DocxExtractedImage matches /api/tools/parse-docx images[] contract.
type DocxExtractedImage struct {
	ID       string `json:"id"`
	Mime     string `json:"mime"`
	Data     string `json:"data"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	Filename string `json:"filename"`
}

// DocxStats matches /api/tools/parse-docx stats contract.
type DocxStats struct {
	MathCount                int `json:"mathCount"`
	ImageCount               int `json:"imageCount"`
	SkippedUnsupportedImages int `json:"skippedUnsupportedImages"`
}

// DocxExtractResult matches /api/tools/parse-docx response contract.
type DocxExtractResult struct {
	Text       string               `json:"text"`
	Paragraphs int                  `json:"paragraphs"`
	Images     []DocxExtractedImage `json:"images"`
	Stats      DocxStats            `json:"stats"`
}

type docxRelEntry struct {
	target     string
	isImageRel bool
}

// ParseDocxNative parses a .docx binary purely in Go (archive/zip + encoding/xml) with
// ZIP bomb limits, XXE/DTD rejection, relationship path-traversal guard, OMML-to-LaTeX
// conversion, and embedded media image extraction with pixel-bomb checks.
func ParseDocxNative(raw []byte) (*DocxExtractResult, error) {
	if len(raw) == 0 || len(raw) > DocxMaxBytes {
		return nil, errors.New("docx exceeds byte budget")
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return nil, fmt.Errorf("invalid zip archive: %w", err)
	}
	if len(zr.File) > DocxMaxZipEntries {
		return nil, errors.New("docx zip entry count exceeded")
	}
	fileByName := make(map[string]*zip.File, len(zr.File))
	for _, f := range zr.File {
		fileByName[f.Name] = f
	}
	docFile, ok := fileByName["word/document.xml"]
	if !ok {
		return nil, errors.New("missing word/document.xml")
	}
	xmlBytes, err := readZipFileBounded(docFile, DocxXMLMaxBytes)
	if err != nil {
		return nil, err
	}

	var rels map[string]docxRelEntry
	if relsFile, hasRels := fileByName["word/_rels/document.xml.rels"]; hasRels {
		relsBytes, rerr := readZipFileBounded(relsFile, DocxRelsMaxBytes)
		if rerr != nil {
			return nil, rerr
		}
		rels, rerr = parseDocxRelsSafe(relsBytes)
		if rerr != nil {
			return nil, rerr
		}
	}

	return parseDocxXMLSafe(xmlBytes, fileByName, rels)
}

func readZipFileBounded(f *zip.File, maxBytes int64) ([]byte, error) {
	if f.UncompressedSize64 > uint64(maxBytes) {
		return nil, errors.New("zip entry exceeds uncompressed byte budget")
	}
	if f.CompressedSize64 > 0 && f.UncompressedSize64/f.CompressedSize64 > DocxMaxCompressionRatio && f.UncompressedSize64 > 1_000_000 {
		return nil, errors.New("zip bomb compression ratio exceeded")
	}
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errors.New("zip entry decompressed stream exceeds budget")
	}
	if f.CompressedSize64 > 0 && uint64(len(data))/f.CompressedSize64 > DocxMaxCompressionRatio && len(data) > 1_000_000 {
		return nil, errors.New("zip bomb ratio exceeded after inflate")
	}
	return data, nil
}

func normalizeDocxRelTarget(target string) (string, error) {
	raw := strings.TrimSpace(target)
	if raw == "" || strings.ContainsAny(raw, "\\\x00") {
		return "", errors.New("invalid docx relationship target")
	}
	var normPath string
	if strings.HasPrefix(raw, "/") {
		normPath = path.Clean(strings.TrimLeft(raw, "/"))
	} else {
		normPath = path.Clean(path.Join("word", raw))
	}
	if normPath == ".." || strings.HasPrefix(normPath, "../") || strings.Contains(normPath, "/../") || !strings.HasPrefix(normPath, "word/") {
		return "", errors.New("docx relationship target escapes word/ directory")
	}
	return normPath, nil
}

func parseDocxRelsSafe(relsBytes []byte) (map[string]docxRelEntry, error) {
	dec := xml.NewDecoder(bytes.NewReader(relsBytes))
	dec.Strict = true
	dec.Entity = map[string]string{}
	rels := make(map[string]docxRelEntry)
	elements := 0

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("invalid docx rels xml: %w", err)
		}
		switch t := tok.(type) {
		case xml.Directive:
			return nil, errors.New("DTD or entity declarations are forbidden in docx XML")
		case xml.StartElement:
			elements++
			if elements > DocxMaxElements {
				return nil, errors.New("docx rels element budget exceeded")
			}
			if t.Name.Local != "Relationship" {
				continue
			}
			var rid, target, relType, targetMode string
			for _, a := range t.Attr {
				switch a.Name.Local {
				case "Id":
					rid = strings.TrimSpace(a.Value)
				case "Target":
					target = strings.TrimSpace(a.Value)
				case "Type":
					relType = strings.TrimSpace(a.Value)
				case "TargetMode":
					targetMode = strings.ToLower(strings.TrimSpace(a.Value))
				}
			}
			if rid == "" || target == "" || targetMode == "external" {
				continue
			}
			isImage := strings.HasSuffix(relType, docxRelImageSuffix) || relType == ""
			if isImage {
				normTarget, nerr := normalizeDocxRelTarget(target)
				if nerr != nil {
					return nil, nerr
				}
				rels[rid] = docxRelEntry{target: normTarget, isImageRel: true}
			} else {
				rels[rid] = docxRelEntry{target: target, isImageRel: false}
			}
		}
	}
	return rels, nil
}

func extractDocxImage(zf *zip.File, zipPath string, nextIdx int, totalBytes int64) (*DocxExtractedImage, int64, bool) {
	if zf == nil {
		return nil, 0, true
	}
	ext := strings.ToLower(path.Ext(zipPath))
	if ext == ".wmf" || ext == ".emf" || ext == ".svg" || ext == ".eps" {
		return nil, 0, true
	}
	raw, err := readZipFileBounded(zf, DocxSingleImageMaxBytes)
	if err != nil || int64(len(raw)) == 0 || totalBytes+int64(len(raw)) > DocxTotalImagesMaxBytes {
		return nil, 0, true
	}
	img, err := assets.DecodeImageBounded(raw, assets.MaxDecodeImageDim, assets.MaxAuditImagePixels)
	if err != nil {
		return nil, 0, true
	}
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if w <= 0 || h <= 0 {
		return nil, 0, true
	}
	outBytes := raw
	mime, _, ok := assets.SniffAllowedUpload(raw)
	if !ok || (mime != "image/png" && mime != "image/jpeg" && mime != "image/webp") {
		var buf bytes.Buffer
		if err := png.Encode(&buf, img); err != nil {
			return nil, 0, true
		}
		outBytes = buf.Bytes()
		mime = "image/png"
		if int64(len(outBytes)) > DocxSingleImageMaxBytes || totalBytes+int64(len(outBytes)) > DocxTotalImagesMaxBytes {
			return nil, 0, true
		}
	}
	_ = image.Point{}
	return &DocxExtractedImage{
		ID:       fmt.Sprintf("img_%d", nextIdx),
		Mime:     mime,
		Data:     base64.StdEncoding.EncodeToString(outBytes),
		Width:    w,
		Height:   h,
		Filename: path.Base(zipPath),
	}, int64(len(outBytes)), false
}
